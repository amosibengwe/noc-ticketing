# Contributing

Everyone on the project can change the code – please use a branch and a pull
request so changes are reviewed before they land on `main`.

## Local setup

```
git clone <repo-url> noc-desk
cd noc-desk
```

Run the GUI (any of these):

```
# Docker (works on Windows, macOS, Linux)
docker compose up --build
# open http://localhost:8080

# or the native Windows backend
powershell -ExecutionPolicy Bypass -File start.ps1
# open http://localhost:8787
```

## Workflow

1. Pull the latest `main`: `git pull origin main`
2. Create a branch: `git checkout -b feature/short-description`
3. Make your change (GUI: `index.html`, `styles.css`, `app.js`; backend: `server/server.ps1`).
4. Test it in the browser and check the console for errors.
5. Commit with a clear message and push:
   ```
   git add .
   git commit -m "Add alarm filter by data centre"
   git push -u origin feature/short-description
   ```
6. Open a pull request on GitHub and ask a teammate to review.

## Rules

- Never commit `server/data/` – it can contain the AIVA token. `.gitignore` already excludes it.
- Keep credentials out of code, commits, screenshots and issues.
- One change per pull request; describe what you tested.
- UI changes should keep the existing dark theme and responsive layout.
