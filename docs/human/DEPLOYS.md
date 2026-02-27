**Deploy to staging:**  
 fly deploy --config fly.staging.toml --app garryslist-staging

https://garryslist-staging.fly.dev
Invite code -> staging

Deploy to production:
fly deploy

**Test locally on your phone (same WiFi):**
1. `bin/rails server -b 0.0.0.0 -p 55030`
2. Find your Mac IP: `ipconfig getifaddr en0`
3. On your phone: `http://<your-ip>:55030`
