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

**Test in Twitter/X in-app browser:**
1. Create a spare X account (don't use your real name; make the username a random string of letters and numbers)
2. Lock it down: Profile pic (left side) -> Settings And Privacy -> Privacy and Safety -> Audience and Tagging -> Protect your posts + Protect your videos
3. Post a tweet that includes `www.garryslist.dev` (this URL points at the Fly staging app)
4. Tap the link in your post — it opens in X's in-app browser
