// Accessibility scan of a running Django site, with axe-core in Chromium.
//
// Crawls every same-origin link signed out, checks the 404 page, crawls again
// signed in (if the config has `login`), and runs the config's flows for
// screens no link reaches. Then it checks that every Django route was
// scanned or is excluded in the config with a reason, so the scan can't
// quietly fall behind the app.
//
// Writes a11y-report.md and a11y-results.json to A11Y_OUT.
// Exit codes:
//   0  the scan ran completely (it may still have found violations)
//   1  the scan couldn't run at all
//   2  the scan ran but is incomplete: a page failed to load, a flow broke,
//      sign-in failed, or a route was neither scanned nor excluded. The
//      "Scan problems" section of the report says what went wrong.
//
// Environment:
//   BASE_URL       the running site (default http://127.0.0.1:8000)
//   A11Y_ROUTES    output of routes.py (required)
//   A11Y_CONFIG    the project's JSON config (optional; see README.md)
//   A11Y_APP_INFO  JSON passed to setup and flow modules as `app` (optional)
//   A11Y_USER      account to sign in with, when the config has `login`
//   A11Y_PASSWORD  its password
//   A11Y_OUT       where to write the report (default the current directory)

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const firstLine = (error) => String(error?.message ?? error).split("\n")[0];

const CONFIG_PATH = process.env.A11Y_CONFIG;
const CONFIG_DIR = CONFIG_PATH ? dirname(resolve(CONFIG_PATH)) : process.cwd();
let userConfig = {};
if (CONFIG_PATH && existsSync(CONFIG_PATH)) {
  userConfig = await readJson(CONFIG_PATH);
} else if (CONFIG_PATH) {
  console.log(`No config at ${CONFIG_PATH}; using the defaults.`);
}
const config = {
  startPaths: ["/"],
  tags: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"],
  maxPages: 200,
  ignoreParams: ["next"],
  exclude: [],
  errorStatus: {},
  notFound: true,
  flows: [],
  ...userConfig,
  login: userConfig.login && {
    url: "/accounts/login/",
    usernameField: "username",
    passwordField: "password",
    submit: "form button[type=submit], form input[type=submit]",
    ...userConfig.login,
  },
  signedOut: { setup: null, ...userConfig.signedOut },
  signedIn: { startPaths: [], setup: null, ...userConfig.signedIn },
};

const BASE = (process.env.BASE_URL || "http://127.0.0.1:8000").replace(/\/$/, "");
const ORIGIN = new URL(BASE).origin;
const OUT = process.env.A11Y_OUT || ".";
const APP = process.env.A11Y_APP_INFO ? await readJson(process.env.A11Y_APP_INFO) : {};

let ROUTES;
try {
  ROUTES = (await readJson(process.env.A11Y_ROUTES)).map((r) => ({ ...r, re: new RegExp(r.regex) }));
} catch (error) {
  console.error(`Can't read the route list from A11Y_ROUTES (${firstLine(error)}).`);
  process.exit(1);
}

// An exclude entry's route; a trailing "*" matches every route under it.
const matches = (entry, route) =>
  entry.route.endsWith("*") ? route.route.startsWith(entry.route.slice(0, -1)) : route.route === entry.route;

// Always skipped unless the config already covers them: the Django admin,
// which is Django's own UI, and logout links, which would end the signed-in
// crawl.
const BUILT_IN_EXCLUDE = ROUTES.flatMap((r) => {
  if (config.exclude.some((e) => matches(e, r))) return [];
  if (r.name?.startsWith("admin:")) return [{ route: r.route, skip: true, builtIn: true, why: "Django admin" }];
  if (/logout/i.test(r.name ?? r.route)) {
    return [{ route: r.route, skip: true, builtIn: true, why: "signs the crawler out" }];
  }
  return [];
});
const EXCLUDE = [...config.exclude, ...BUILT_IN_EXCLUDE];

// Not Django routes, and never pages.
const NOT_PAGES = [/^\/static\//, /^\/media\//];
const LOGIN_PATH = config.login && new URL(config.login.url, BASE).pathname;

const scans = []; // { context, url, violations }
const problems = []; // anything that made the scan incomplete
const covered = new Set(); // Django routes scanned, by route string

function routeOf(href) {
  const path = new URL(href, BASE).pathname;
  return ROUTES.find((r) => r.re.test(path));
}

function excludedBy(route) {
  return EXCLUDE.find((e) => matches(e, route));
}

function cover(href) {
  const route = routeOf(href);
  if (route) covered.add(route.route);
}

async function scan(page, context) {
  const results = await new AxeBuilder({ page }).withTags(config.tags).analyze();
  const url = page.url().replace(ORIGIN, "");
  scans.push({ context, url, violations: results.violations });
  cover(page.url());
  const n = results.violations.reduce((sum, v) => sum + v.nodes.length, 0);
  console.log(`${n ? "✗" : "✓"} [${context}] ${url}${n ? ` (${n})` : ""}`);
}

function followable(href) {
  let url;
  try {
    url = new URL(href, BASE);
  } catch {
    return null;
  }
  if (url.origin !== ORIGIN) return null;
  if (NOT_PAGES.some((re) => re.test(url.pathname))) return null;
  const route = routeOf(url.href);
  if (route && excludedBy(route)?.skip) return null;
  url.hash = "";
  // Params like "?next=" change where a form goes afterwards, not the page.
  for (const name of config.ignoreParams) url.searchParams.delete(name);
  return url.href;
}

async function crawl(page, context, startPaths) {
  const queue = [...new Set(startPaths.map((p) => new URL(p, BASE).href))];
  const seen = new Set(queue);
  const scanned = new Set();
  let count = 0;
  while (queue.length && count < config.maxPages) {
    const url = queue.shift();
    if (scanned.has(url)) continue;
    let response;
    try {
      response = await page.goto(url, { waitUntil: "networkidle" });
    } catch (error) {
      problems.push(`[${context}] ${url.replace(ORIGIN, "")}: ${firstLine(error)}`);
      continue;
    }
    const type = response?.headers()["content-type"] || "";
    if (!type.includes("text/html")) continue;
    const expected = config.errorStatus[routeOf(url)?.route];
    if (response.status() >= 400 && response.status() !== expected) {
      problems.push(`[${context}] ${url.replace(ORIGIN, "")}: HTTP ${response.status()}`);
    }
    // A redirect can land somewhere skipped, or somewhere already scanned.
    const landed = followable(page.url());
    if (!landed) continue;
    // A route that redirects to a scanned page counts as scanned, except a
    // redirect to sign in, which says nothing about the page itself.
    if (new URL(landed).pathname !== LOGIN_PATH) cover(url);
    if (scanned.has(landed)) continue;
    scanned.add(landed);
    count++;
    await scan(page, context);
    const hrefs = await page.$$eval("a[href]", (as) => as.map((a) => a.href));
    for (const href of hrefs) {
      const next = followable(href);
      if (next && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  if (queue.length) {
    problems.push(`[${context}] stopped at maxPages=${config.maxPages}; ${queue.length} pages not scanned`);
  }
}

// The 404 page, which no link leads to.
async function notFound(page) {
  const response = await page.goto(`${BASE}/a11y-scan-no-such-page/`);
  if (response?.status() !== 404) {
    problems.push(`404 page: expected HTTP 404, got ${response?.status()}`);
  }
  await scan(page, "signed out: 404");
}

async function signIn(page) {
  const { login } = config;
  if (!login) throw new Error("the config has no `login` section");
  const user = process.env.A11Y_USER;
  const password = process.env.A11Y_PASSWORD;
  if (!user || !password) throw new Error("A11Y_USER and A11Y_PASSWORD are not set");
  await page.goto(new URL(login.url, BASE).href);
  await page.locator(`[name="${login.usernameField}"]`).fill(user);
  await page.locator(`[name="${login.passwordField}"]`).fill(password);
  await page.locator(login.submit).first().click();
  try {
    await page.waitForURL((url) => url.pathname !== LOGIN_PATH, { timeout: 10_000 });
  } catch {
    throw new Error(`still on ${LOGIN_PATH} after submitting; check \`login\` in the config and the account`);
  }
}

async function importModule(path) {
  return (await import(pathToFileURL(resolve(CONFIG_DIR, path)).href)).default;
}

// What setup and flow modules receive. `step` names the failing step in the
// error; `newPage` opens a page in a fresh browser context (its own cookies).
function moduleApi(browser, label, contexts) {
  return {
    app: APP,
    baseUrl: BASE,
    browser,
    scan: (page, name) => scan(page, `${label}: ${name}`),
    signIn,
    async newPage({ signedIn = false } = {}) {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      page.on("dialog", (d) => d.dismiss());
      if (signedIn) await signIn(page);
      return page;
    },
    async step(name, fn) {
      try {
        return await fn();
      } catch (error) {
        throw new Error(`step "${name}": ${firstLine(error)}`);
      }
    },
  };
}

// Runs a crawl's setup module, which may return extra start paths.
async function runSetup(browser, page, path, label) {
  if (!path) return [];
  try {
    const setup = await importModule(path);
    return (await setup({ ...moduleApi(browser, label, []), page })) ?? [];
  } catch (error) {
    throw new Error(`${label} setup (${path}): ${firstLine(error)}`);
  }
}

async function signedOutCrawl(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("dialog", (d) => d.dismiss());
  let extra = [];
  try {
    extra = await runSetup(browser, page, config.signedOut.setup, "signed out");
  } catch (error) {
    problems.push(firstLine(error));
  }
  await crawl(page, "signed out", [...extra, ...config.startPaths]);
  if (config.notFound) await notFound(page);
  await context.close();
}

async function signedInCrawl(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("dialog", (d) => d.dismiss());
  try {
    await signIn(page);
    const extra = await runSetup(browser, page, config.signedIn.setup, "signed in");
    const start = config.signedIn.startPaths.length ? config.signedIn.startPaths : config.startPaths;
    await crawl(page, "signed in", [...extra, ...start]);
  } catch (error) {
    // Crawling now could scan signed-out pages and call them signed in.
    problems.push(`signed in: ${firstLine(error)}; signed-in pages not scanned`);
  }
  await context.close();
}

async function runFlow(browser, path) {
  const label = basename(path).replace(/\.m?js$/, "");
  const contexts = [];
  try {
    const flow = await importModule(path);
    await flow(moduleApi(browser, label, contexts));
  } catch (error) {
    problems.push(`flow ${path}: ${firstLine(error)}`);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
}

// Every route must be scanned or excluded, and every exclusion must still
// match a route.
function checkCoverage() {
  const routes = [...new Map(ROUTES.map((r) => [r.route, r])).values()];
  for (const r of routes) {
    if (!covered.has(r.route) && !excludedBy(r)) {
      problems.push(
        `route not scanned: ${r.route}${r.name ? ` (${r.name})` : ""}. ` +
          "Link to it, add it to a crawl's start paths, or add it to `exclude` in the config with a reason.",
      );
    }
  }
  for (const e of config.exclude) {
    if (!routes.some((r) => excludedBy(r) === e)) {
      problems.push(`exclude entry "${e.route}" matches no route; update or remove it in the config`);
    }
  }
}

function cell(text) {
  return String(text).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

function report() {
  // One section per rule, listing every page and element it failed on.
  const rules = new Map();
  for (const { context, url, violations } of scans) {
    for (const v of violations) {
      if (!rules.has(v.id)) rules.set(v.id, { ...v, hits: [] });
      for (const node of v.nodes) rules.get(v.id).hits.push({ context, url, node });
    }
  }
  const order = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  const sorted = [...rules.values()].sort(
    (a, b) => (order[a.impact] ?? 4) - (order[b.impact] ?? 4) || b.hits.length - a.hits.length,
  );
  const total = sorted.reduce((sum, r) => sum + r.hits.length, 0);
  const pages = new Set(scans.filter((s) => s.violations.length).map((s) => `${s.context} ${s.url}`));

  const lines = [
    `Scanned ${scans.length} pages and screens with axe-core (tags: ${config.tags.join(", ")}).`,
    "",
  ];
  if (problems.length) {
    lines.push(
      "### Scan problems",
      "",
      "**The scan is incomplete**, so pages may be missing from the results below. " +
        "This usually means the app changed and the scan's config or flows need updating.",
      "",
      ...problems.map((p) => `- ${p}`),
      "",
    );
  }
  lines.push(
    total
      ? `Found **${total}** failing elements across **${sorted.length}** rules on **${pages.size}** pages.`
      : "No violations found.",
    "",
  );
  if (sorted.length) {
    lines.push("| Impact | Rule | Elements | Pages |", "| --- | --- | --- | --- |");
    for (const r of sorted) {
      const ruleUrls = new Set(r.hits.map((h) => `${h.context} ${h.url}`));
      lines.push(`| ${r.impact} | [${r.id}](${r.helpUrl}): ${cell(r.help)} | ${r.hits.length} | ${ruleUrls.size} |`);
    }
    lines.push("");
  }
  for (const r of sorted) {
    lines.push(`### ${r.impact}: ${r.id}`, "", `${r.description} [How to fix](${r.helpUrl})`, "");
    lines.push("| Page | Element | Problem |", "| --- | --- | --- |");
    for (const { context, url, node } of r.hits.slice(0, 50)) {
      const html = node.html.length > 120 ? `${node.html.slice(0, 117)}...` : node.html;
      const why = node.failureSummary?.replace(/^Fix (any|all) of the following:\s*/i, "") ?? "";
      lines.push(`| ${cell(context)}: \`${cell(url)}\` | \`${cell(html)}\` | ${cell(why)} |`);
    }
    if (r.hits.length > 50) lines.push(`| … | ${r.hits.length - 50} more | |`);
    lines.push("");
  }
  lines.push("<details><summary>Pages scanned</summary>", "");
  for (const s of scans) {
    const n = s.violations.reduce((sum, v) => sum + v.nodes.length, 0);
    lines.push(`- ${n ? "✗" : "✓"} ${s.context}: \`${s.url}\`${n ? ` (${n})` : ""}`);
  }
  lines.push("", "</details>", "", "<details><summary>Routes not scanned on purpose</summary>", "");
  for (const e of config.exclude) lines.push(`- \`${e.route}\`: ${e.why ?? "no reason given"}`);
  const builtIn = Object.groupBy(BUILT_IN_EXCLUDE, (e) => e.why);
  for (const [why, entries] of Object.entries(builtIn)) {
    lines.push(`- ${entries.length} route${entries.length === 1 ? "" : "s"}, skipped by default: ${why}`);
  }
  lines.push("", "</details>", "");
  return { markdown: lines.join("\n"), total };
}

const browser = await chromium.launch();
try {
  await signedOutCrawl(browser);
  if (config.login) await signedInCrawl(browser);
  for (const path of config.flows) await runFlow(browser, path);
} finally {
  await browser.close();
}
checkCoverage();

const { markdown, total } = report();
await writeFile(join(OUT, "a11y-report.md"), markdown);
await writeFile(
  join(OUT, "a11y-results.json"),
  JSON.stringify({ total, complete: !problems.length, problems, scans }, null, 2),
);
console.log(`\n${total} failing elements across ${scans.length} pages. See a11y-report.md.`);
if (!scans.length) process.exit(1);
if (problems.length) {
  console.error(`\nThe scan is incomplete:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(2);
}
