# Django accessibility scan

A GitHub Action that starts your Django site, checks every page against WCAG
2.2 A and AA with [axe-core](https://github.com/dequelabs/axe-core), and keeps
one GitHub issue listing what fails.

- **Crawls** every same-origin link signed out, and again signed in, and checks
  the 404 page.
- **Runs flows** you write for screens no link reaches: pages behind a POST,
  multi-browser interactions, JavaScript-driven states.
- **Checks coverage.** It asks Django for every URL pattern and reports any
  route that was neither scanned nor excluded with a reason, so the scan
  can't quietly fall behind the app.
- **Files one issue** labelled `accessibility` on pushes to the default
  branch, updated on each run and closed when a complete scan finds nothing.
  On pull requests the report goes in the job summary.

## Usage

```yaml
# .github/workflows/accessibility.yml
name: Accessibility
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  scan:
    runs-on: ubuntu-latest
    env:
      DEBUG: "False"   # if your settings read these from the environment
      ALLOWED_HOSTS: localhost,127.0.0.1
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.13"
      - run: pip install -r requirements.txt
      - uses: hcientist/django-a11y-gh-action@main
        with:
          setup: python manage.py loaddata demo.json
```

The action runs, in order:

1. `migrate`, then `createsuperuser --noinput` for a test account (`a11ybot`
   with a random password) unless `create-user` is `"false"`.
2. Your `setup` commands.
3. A list of every route, from `manage.py shell`, and your `app-info` command.
4. Your `server` command, or `runserver --insecure --noreload`, which serves
   static files even with `DEBUG=False`.
5. The scan. Then it stops the server, uploads the report as the
   `a11y-report` artifact, files the issue, and fails the job if the scan was
   incomplete.

The first run on a new project will usually be incomplete: the report lists
each route the crawl didn't reach. Add start paths, flows or `exclude`
entries in the config until it's complete.

### Inputs

| Input | Default | |
| --- | --- | --- |
| `python` | `python` | How to run Python with the project installed. |
| `working-directory` | `.` | The directory that holds `manage.py`. |
| `setup` | | Shell commands run after `migrate`, before the server starts: fixtures, seeding, `collectstatic`. |
| `server` | runserver | Shell command that starts the site at `base-url`. |
| `base-url` | `http://127.0.0.1:8000` | |
| `config` | `.github/a11y.json` | The scan's config, relative to `working-directory`. Optional. |
| `app-info` | | Shell command that prints JSON about your data, such as a seeded object's ID. Setup and flow modules get it as `app`. |
| `create-user` | `"true"` | Set to `"false"` if `createsuperuser --noinput` can't make your user model, and set `A11Y_USER` and `A11Y_PASSWORD` in the job's env to an account your `setup` creates. |
| `file-issue` | `"true"` | |
| `issue-label` | `accessibility` | |
| `issue-title` | `Accessibility violations found by automated scan` | |
| `fail-on-incomplete` | `"true"` | |
| `fail-on-violations` | `"false"` | Set to `"true"` to block pull requests on violations. |
| `github-token` | `github.token` | Needs `issues: write`. |

Outputs: `violations` (number of failing elements), `complete` (`true` or
`false`) and `report` (path to the Markdown report).

### With uv

Run the server from the virtualenv, not with `uv run`. A `uv run` left running
holds uv's cache lock, and `astral-sh/setup-uv`'s cleanup at the end of the
job waits on it and fails.

```yaml
      - uses: astral-sh/setup-uv@v6
      - run: uv sync --frozen
      - uses: hcientist/django-a11y-gh-action@main
        with:
          python: .venv/bin/python
```

## Config

All keys are optional. Paths to modules are relative to the config file.

```json
{
  "startPaths": ["/", "/about/"],
  "tags": ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"],
  "maxPages": 200,
  "ignoreParams": ["next"],
  "notFound": true,
  "errorStatus": { "accounts/login/error/": 401 },
  "login": {
    "url": "/accounts/login/",
    "usernameField": "username",
    "passwordField": "password",
    "submit": "form button[type=submit], form input[type=submit]"
  },
  "signedOut": { "setup": "signed-out-setup.mjs" },
  "signedIn": { "startPaths": ["/dashboard/"], "setup": "signed-in-setup.mjs" },
  "flows": ["checkout.mjs"],
  "exclude": [
    { "route": "api/*", "skip": true, "why": "JSON API" },
    { "route": "orders/<int:pk>/cancel/", "why": "POST only" }
  ]
}
```

| Key | |
| --- | --- |
| `startPaths` | Where the signed-out crawl starts. The signed-in crawl uses these too unless `signedIn.startPaths` is set. |
| `tags` | axe-core rule tags to check. |
| `maxPages` | Pages per crawl. Hitting it makes the scan incomplete. |
| `ignoreParams` | Query parameters that don't change the page, so `/login/?next=/a/` and `/login/?next=/b/` count as one. |
| `notFound` | Also scan the 404 page. |
| `errorStatus` | Routes that answer with an error status on purpose. Any other 4xx or 5xx makes the scan incomplete. |
| `login` | Turns on the signed-in crawl. The defaults suit `django.contrib.auth`; for django-allauth set `"usernameField": "login"`. |
| `signedOut.setup`, `signedIn.setup` | A module run before that crawl, on the crawl's page. It may return extra start paths. |
| `flows` | Modules run after the crawls. |
| `exclude` | Routes not scanned, with `why` shown in the report. `route` is the Django route string, as in `urls.py` with prefixes joined; a trailing `*` matches every route under it. `skip: true` also stops the crawler following links to it: use it for anything that changes data on GET, leaves the site, or isn't an HTML page. An entry that matches no route makes the scan incomplete. |

The Django admin and logout routes are skipped by default.

## Setup and flow modules

A module's default export receives:

| | |
| --- | --- |
| `page` | Setup modules only: the crawl's page, already signed in for `signedIn.setup`. |
| `newPage({ signedIn })` | A page in a fresh browser context with its own cookies. Closed for you afterwards. |
| `scan(page, name)` | Check the page as it is now. Shown in the report as `<module>: <name>`. |
| `step(name, fn)` | Run `fn`, naming the step in the error if it throws. |
| `signIn(page)` | Sign in with the test account. |
| `app` | The JSON your `app-info` command printed. |
| `baseUrl` | The site's URL. |
| `browser` | The Playwright browser, if you need more control. |

A thrown error stops the module and makes the scan incomplete, with the
message in the report's "Scan problems".

```js
// .github/a11y/checkout.mjs
export default async function ({ baseUrl, newPage, scan, step }) {
  const page = await newPage({ signedIn: true });
  await step("add to cart", async () => {
    await page.goto(`${baseUrl}/products/1/`);
    await page.getByTestId("add-to-cart").click();
  });
  await scan(page, "cart with an item");
}
```

Find controls by `data-testid` rather than wording or styling, so redesigns
don't break the flow.

## Running it locally

Start your site with a migrated database and a test account, then:

```sh
git clone https://github.com/hcientist/django-a11y-gh-action ~/django-a11y-gh-action
cd ~/django-a11y-gh-action && npm ci && npx playwright install chromium
cd /path/to/your/project
A11Y_ROUTES_OUT=/tmp/routes.json python manage.py shell -c "$(cat ~/django-a11y-gh-action/routes.py)"
A11Y_ROUTES=/tmp/routes.json A11Y_CONFIG=.github/a11y.json \
  A11Y_USER=… A11Y_PASSWORD=… node ~/django-a11y-gh-action/scan.mjs
```

Add `A11Y_APP_INFO=<file>` if you use `app-info`, and `BASE_URL` if the site
isn't at `http://127.0.0.1:8000`. The report is written to `a11y-report.md`
and `a11y-results.json`.
