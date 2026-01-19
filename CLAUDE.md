# Claude Context for Garry's List

## Project Overview

Garry's List is a 501(c)(4) civic engagement platform for the Bay Area and California. The app allows users to sign up, get verified by uploading donation receipts, and access members-only content.

## Architecture

### Models
- `User` - Authentication, verification status (unverified/pending_review/verified), admin flag
- `Post` - Blog posts with ActionText content, visibility (public/members_only), status (draft/published/archived)
- `Comment` - Threaded comments on posts (verified members only)
- `DonationReceipt` - Uploaded receipts for verification, status (pending/approved/rejected)
- `TeamMember` - Team page entries with photos
- `Session` - Rails 8 authentication sessions

### Key Controllers
- `PagesController` - Homepage, team page
- `PostsController` - Blog listing and show
- `VerificationsController` - Upload donation receipts
- `CommentsController` - Post comments (Turbo Stream)
- `Admin::*` - Admin panel controllers

### Authentication
- Uses Rails 8 built-in authentication generator
- Google OAuth via `oauth2` gem (OauthController)
- Custom registration flow (RegistrationsController)

## Design System

### Colors (Muted Patriotic Theme)
- Primary: Slate (slate-700, slate-800) - muted navy blue
- Accent: Rose (rose-700, rose-800) - muted red
- Text: Gray scale (gray-500 through gray-900)

### Logo
- Located at `app/assets/images/logo.png`
- Bear logo with "Garry's List" text and stars
- Current display size: 205x116px (1/3 of source)
- Source PNG: 616x347px

### Key Tailwind Notes
- Using Tailwind CSS v4 with CSS-first configuration
- Config in `app/assets/tailwind/application.css`
- Arbitrary values like `h-[174px]` require `bin/rails tailwindcss:build`
- For logo sizing, inline styles work more reliably than Tailwind classes

## Common Tasks

### Rebuild Tailwind CSS
```bash
bin/rails tailwindcss:build
```

### Crop/Edit Logo with ImageMagick
```bash
# Trim whitespace
magick logo.png -trim +repage logo.png

# Crop from left/top
magick logo.png -crop +10+10 +repage logo.png

# Check dimensions
sips -g pixelWidth -g pixelHeight logo.png
```

### Run Server
```bash
bin/rails server
```

## File Locations

- Views: `app/views/`
- Layout: `app/views/layouts/application.html.erb`
- Homepage: `app/views/pages/home.html.erb`
- Logo: `app/assets/images/logo.png`
- Tailwind config: `app/assets/tailwind/application.css`
- Routes: `config/routes.rb`

## Verification Flow

1. User signs up (unverified)
2. User uploads donation receipts at `/verification`
3. Admin reviews receipts in admin panel
4. When approved receipts total $1,000+, user becomes verified
5. Verified users can comment and access members-only posts
