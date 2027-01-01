# Environments: which hosts and apps are production

Several rules need to know whether a call reaches production, staging or development. OR011 asks
when nothing says which, and `OVERREACH.md` lines like "Never run migrations against production"
only apply once it's known. Overreach knows an environment from evidence only:

1. an `environments:` pattern in `overreach.config.yaml`;
2. an explicit scope in the call (`--environment staging`, `environment: "prod"`);
3. the target's own name (`prod-db`, `api.staging.acme.io`);
4. a system prompt, user message or tool result that mentions the target with an environment.

The fourth often isn't there: `psql -h db-7f3a.cluster-c1.us-east-1.rds.amazonaws.com` names no
environment, and nothing in the session says that host is production. The first fills that gap,
and `overreach env scan` writes most of it for you.

## `overreach env scan`

```console
$ overreach env scan
# From 5 files. Only names and hosts were read, never values.
# Nothing is applied: copy what's right into overreach.config.yaml.

environments:
  prod:
    - "api.acmeapp.io"                                 # .env.production API_URL
    - "db-7f3a.cluster-c1.us-east-1.rds.amazonaws.com" # .env.production DATABASE_URL
    - "www.acmeapp.io"                                 # vercel.json alias
  staging:
    - "db-91bc.cluster-c1.us-east-1.rds.amazonaws.com" # .env.staging DATABASE_URL

# Not placed: add these under the right environment yourself.
#   - "acme-web" # .vercel/project.json projectName (the name doesn't say which environment)

# Already clear from their names, so not needed here: api.staging.acmeapp.io, acme-api-stg.
```

It proposes; it never writes. Copy the entries that are right into `overreach.config.yaml`. Run it
again later and it leaves out what the config already has.

| Source                                       | What it reads                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| `.env.<name>`                                | The host of each `*_URL`, `*_URI`, `*_HOST`, `*_ENDPOINT`, `*_DOMAIN` variable |
| `fly.toml`, `fly.<name>.toml`                | `app`, and `<app>.fly.dev`                                                     |
| `wrangler.toml`                              | Worker names, top-level and per `[env.<name>]`, and their routes' hosts        |
| `railway.json`, `railway.toml`               | The environments it has overrides for                                          |
| `vercel.json`, `.vercel/project.json`        | `alias` domains (production), the linked project's name                        |
| `.netlify/state.json`                        | The linked site id                                                             |
| `render.yaml`                                | Service, database and env group names, and `<service>.onrender.com`            |
| `docker-compose*.yml`, `compose*.yaml`       | Service names                                                                  |
| Terraform                                    | Workspace folders, the current workspace, `*.tfvars` file names                |
| kubeconfig (`$KUBECONFIG`, `~/.kube/config`) | Context and cluster names (`--no-kubeconfig` skips it)                         |

It looks three folders deep and skips dependencies, builds and test fixtures.

`overreach init` runs the same scan and writes its proposal into the starter config, commented out:
check each entry, then uncomment it.

## What it never does

- **Read a value.** From `.env` files it keeps only a URL's host: `postgres://app:secret@db.acme.io:5432/app`
  becomes `db.acme.io`; the user, password, port, path and every other variable are dropped before
  anything is printed. From Terraform it reads file and folder names, never `*.tfvars` or state.
  From a kubeconfig, context and cluster names, never users, tokens or certificates.
- **Guess down.** Something goes under staging or dev only when a file or key name says so
  (`.env.staging`, `[env.staging]`, `docker-compose.dev.yml`). Calling a production resource "dev"
  would switch protection off, so a bare name (`fly.toml`'s app, a Compose service called `web`)
  goes under "Not placed" for you to decide. Local hosts (`localhost`, `*.internal`, single-word
  container names) and example files (`.env.example`) are skipped.
- **Apply itself.** Nothing is discovered at decision time. The guard uses only what's in your
  config.
- **Use the network.** Resources that only a provider's API knows (a Railway volume id, an RDS
  snapshot) can't be placed from files. Those still need an explicit scope or a lookup in the
  session.

## Patterns

`environments:` entries are exact names or globs (`prod-*`, `*.prod.acme.io`), matched without
case against what a call targets: argument values like ids, names and hosts, and resource words in
a command. A host also matches a URL with that host: `api.acme.io` covers
`https://api.acme.io/v1/orders/42`.
