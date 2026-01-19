# Garry's List

A 501(c)(4) civic engagement platform for the Bay Area and California. Garry's List is a community of engaged citizens working to make California a better place to live, work, and raise a family.

## Features

- **User Authentication**: Email/password and Google OAuth signup/login
- **Member Verification**: Upload donation receipts ($1,000+ threshold) to become a verified member
- **Blog/CMS**: Public and members-only posts with rich text content
- **Comments**: Verified members can comment on posts
- **Admin Panel**: Manage users, posts, donation receipts, and team members

## Tech Stack

- Rails 8.1
- PostgreSQL
- Tailwind CSS v4
- ActionText (rich text)
- ActiveStorage (file uploads)
- Hotwire (Turbo + Stimulus)

## Setup

```bash
# Install dependencies
bundle install

# Setup database
bin/rails db:create db:migrate db:seed

# Build Tailwind CSS
bin/rails tailwindcss:build

# Start the server
bin/rails server
```

## Default Admin Account

After running seeds:
- Email: `admin@garryslist.org`
- Password: `password123`

## Environment Variables

For Google OAuth, add to Rails credentials:
```yaml
google:
  client_id: your_client_id
  client_secret: your_client_secret
```

## Key Routes

- `/` - Homepage
- `/posts` - Blog
- `/team` - Team page
- `/verification` - Upload donation receipts
- `/admin` - Admin dashboard (admin users only)

## License

Proprietary - All rights reserved.
