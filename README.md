# Garry's List

A 501(c)(4) civic engagement platform for the Bay Area and California.

## Documentation

| Doc | Purpose |
|-----|---------|
| **CLAUDE.md** | Architecture, conventions, AI context |
| **MAINTENANCE.md** | Rake tasks, troubleshooting, operations |
| **TESTING.md** | Running and writing tests |
| **CHANGELOG.md** | Version history |

## Quick Start

```bash
# Install dependencies
bundle install

# Database setup (requires PostgreSQL with PostGIS + pgvector)
bin/rails db:create db:migrate db:seed
bin/rails districts:import_all

# Load content from S3
bin/rails seeds:download
bin/rails seeds:import
bin/rails rag:rebuild  # Requires OPENAI_API_KEY

# Start server (pick one)
bin/dev                # Recommended: runs web + css + worker via foreman
bin/rails server       # Web only (no background jobs)
```

## Local Development

The app uses Solid Queue for background jobs. To run the full stack locally:

```bash
bin/dev   # Runs all processes from Procfile.dev
```

This starts:
- **web**: Rails server on port 3000
- **css**: Tailwind CSS watcher
- **worker**: Solid Queue worker for background jobs

Or run processes separately:
```bash
bin/rails server              # Web server
bin/rails tailwindcss:watch   # CSS watcher
bin/rails solid_queue:start   # Background worker
```

**Note:** Without the worker running, background jobs (X sync, post generation, etc.) won't process.

## Default Admin

After seeds: `admin@garryslist.org` / `password123`

## Credentials

Add to `bin/rails credentials:edit`:

```yaml
google:
  client_id: xxx
  client_secret: xxx
anthropic:
  api_key: xxx
openai:
  api_key: xxx
firecrawl:
  api_key: xxx
x:
  bearer_token: xxx
```

## Key Routes

- `/` - Homepage
- `/posts` - Blog
- `/chat` - AI assistant
- `/admin` - Admin panel

## Database Requirements

PostgreSQL with `postgis` and `vector` extensions.

## License

Proprietary - All rights reserved.
