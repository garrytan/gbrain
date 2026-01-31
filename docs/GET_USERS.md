# GET USERS: Product Spec

## Objective
Convert anonymous readers into email subscribers and eventually verified members.

**North Star Metric:** Email subscribers
**Secondary Metrics:** Return visitors, time on site, chat sessions started

---

## Priority Matrix

| # | Feature | Priority | Impact | Effort | Dependencies |
|---|---------|----------|--------|--------|--------------|
| 1 | Homepage Redesign (Vanity Fair) | P0 | High | Medium | None |
| 2 | Email Popup (article pages) | P0 | High | Low | None |
| 3 | Inline Email Bar (homepage) | P0 | High | Low | #1 |
| **18** | **Garry as Reply Guy (manual)** | **P0** | **High** | **Zero** | **Content ready** |
| 4 | Weekly Digest Email | P1 | High | Low | #2 or #3 |
| 5 | Shareable Poll Results | P1 | High | Medium | None |
| 6 | Election Countdown + Ballot Guide | P1 | High | Medium | None |
| 7 | "What's Your District?" | P1 | Medium | Medium | None |
| **19** | **"Source" Content Strategy** | **P1** | **High** | **Low** | **Writing time** |
| 8 | Referral Program (waitlist) | P2 | Medium | Medium | #2 or #3 |
| 9 | SMS Alerts | P2 | Medium | Low | Twilio |
| 10 | Scroll-Triggered Topic Modals | P2 | Medium | Medium | None |
| 11 | Garry's Direct Questions | P2 | Medium | Low | #10 |
| 12 | "I Voted" Social Sharing | P2 | Medium | Low | None |
| 13 | Embeddable Widgets | P3 | Low | Medium | #5 |
| 14 | Guest Contributor Program | P3 | Low | High | Verification system |
| 15 | X/Twitter Reply Bot | P3 | Low | Medium | X API |
| 16 | Live Chat Sessions | P3 | Low | High | ActionCable |
| 17 | Video Chat | P3 | Low | High | Daily.co/WebRTC |

---

## P0: Must Ship First

### 1. Homepage Redesign (Vanity Fair Style)

**Problem:** Current homepage leads with chat - too high a bar for cold visitors.

**Solution:** Pure media homepage. Content sells itself.

**Layout: 3-Column Grid**
```
┌──────────────────────────────────────────────────────────────────────────────┐
│  [SUBSCRIBE]        GARRY'S LIST              [NEWSLETTERS] [MENU]           │
│              HOUSING  TRANSIT  ELECTIONS  PUBLIC SAFETY                      │
├──────────────────────────────────────────────────────────────────────────────┤
│                           │                              │                   │
│  ┌─────────────────────┐  │  ┌────────────────────────┐  │  LATEST STORIES   │
│  │      [IMAGE]        │  │  │                        │  │  ───────────────  │
│  │                     │  │  │     HERO IMAGE         │  │                   │
│  ├─────────────────────┤  │  │     (biggest)          │  │  HOUSING          │
│  │ CATEGORY            │  │  │                        │  │  Headline   [img] │
│  │ Headline            │  │  ├────────────────────────┤  │                   │
│  │ BY AUTHOR           │  │  │ Big Headline           │  │  TRANSIT          │
│  └─────────────────────┘  │  │ Subhead/excerpt        │  │  Headline   [img] │
│                           │  │ BY AUTHOR              │  │                   │
│  ┌─────────────────────┐  │  └────────────────────────┘  │  ELECTIONS        │
│  │      [IMAGE]        │  │                              │  Headline   [img] │
│  ├─────────────────────┤  │  ┌────────────────────────┐  │                   │
│  │ CATEGORY            │  │  │ Mid-card with excerpt  │  │  PUBLIC SAFETY    │
│  │ Headline            │  │  │ BY AUTHOR       [img]  │  │  Headline   [img] │
│  │ BY AUTHOR           │  │  └────────────────────────┘  │                   │
│  └─────────────────────┘  │                              │                   │
│                           │                              │                   │
│  LEFT: Medium Cards       │  CENTER: Hero + Mid Cards    │  RIGHT: Small     │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Card Types:**
| Card | Location | Image | Elements |
|------|----------|-------|----------|
| Hero | Center top | Large 16:9 | Category, headline, excerpt, byline |
| Medium | Left column | 4:3 on top | Category, headline, byline |
| Mid | Center below hero | Thumbnail right | Category, headline, excerpt, byline |
| Small | Right column | Tiny thumbnail | Category, headline, byline |

**Content Population:**
```ruby
@hero_post = Post.published.pinned.first || Post.published.recent.first
@left_posts = Post.published.recent.offset(1).limit(4)
@mid_posts = Post.published.recent.offset(5).limit(2)
@latest_posts = Post.published.recent.limit(8)
```

**Mobile:** Single column stack (hero → latest → medium cards)

**Success Metric:** Time on homepage, scroll depth, click-through to articles

---

### 2. Email Popup (Article Pages)

**Trigger:** After 30% scroll OR 30 seconds on page

**Design:**
```
┌─────────────────────────────────────────────────────────────┐
│                                                         [X] │
│  Garry's List                                               │
│  Bay Area politics, explained.                              │
│                                                             │
│  Get the stories that matter, before they trend.            │
│                                                             │
│  [Enter your email___________________] [Sign Up]            │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

**Behavior:**
- Slides up from bottom, doesn't block content
- Dismissible (X button)
- Remember dismissal 7 days (localStorage)
- Don't show to logged-in users or existing subscribers

**Technical:**
- Model: `EmailSubscriber` (email, source_url, utm_params, created_at)
- Stimulus: `email_popup_controller.js`
- Turbo Stream for success state

**Success Metric:** Popup → email conversion rate (target: 3-5%)

---

### 3. Inline Email Bar (Homepage)

**Location:** Between hero and content, or in right column header

**Design:**
```
┌─────────────────────────────────────────────────────────────┐
│  Get Bay Area politics in your inbox.                       │
│  [Enter your email___________________] [Subscribe]          │
└─────────────────────────────────────────────────────────────┘
```

**Success Metric:** Homepage visitors → subscribers (target: 1-2%)

---

## P1: High Impact, Ship Soon

### 4. Weekly Digest Email

**Frequency:** Every Sunday morning

**Content:**
```
Subject: This Week in Bay Area Politics

TOP STORIES
• [Headline 1] - 2 min read
• [Headline 2] - 3 min read
• [Headline 3] - 2 min read

COMING UP
• Tuesday: Board of Supervisors votes on housing
• Thursday: BART safety meeting

GARRY'S TAKE
"The housing debate this week revealed..."

[Read more on Garry's List]
```

**Technical:** ActionMailer + Sidekiq scheduled job

**Success Metric:** Open rate (target: 40%+), click rate (target: 10%+)

---

### 5. Shareable Poll Results

**Flow:** Read article → see poll → vote → see results → share

**Design:**
```
┌─────────────────────────────────────────┐
│  "Should SF build more housing?"        │
│                                         │
│  ████████████████░░░░  78% Yes          │
│  ████░░░░░░░░░░░░░░░░  15% Some         │
│  █░░░░░░░░░░░░░░░░░░░   7% No           │
│                                         │
│  1,247 Bay Area residents voted         │
│                                         │
│  [Share on X] [Copy Link]               │
└─────────────────────────────────────────┘
```

**Viral Loop:** Vote → share → friend clicks → votes → shares

**Technical:**
- Model: `Poll` (question, post_id), `PollOption`, `PollVote`
- Anonymous voting (cookie/fingerprint)
- OG image generation for share cards

**Success Metric:** Votes per poll, share rate, traffic from shares

---

### 6. Election Countdown + Ballot Guide

**Location:** Prominent on homepage during election season

**Design:**
```
┌─────────────────────────────────────────┐
│  🗳️ 47 DAYS until June 4 Primary        │
│                                         │
│  ON YOUR BALLOT:                        │
│  • Mayor: Breed vs Lurie vs Farrell     │
│  • Prop A: Housing Bond                 │
│  • Prop B: Police Staffing              │
│                                         │
│  [See Garry's recommendations]          │
│                                         │
│  [Get email reminder to vote]           │
└─────────────────────────────────────────┘
```

**Email Capture:** "Remind me to vote" = natural email collection

**Success Metric:** Search traffic, email signups, guide pageviews

---

### 7. "What's Your District?" Personalization

**Flow:** Enter address → see YOUR supervisor, YOUR ballot

**Design:**
```
┌─────────────────────────────────────────┐
│  What's happening in YOUR district?     │
│                                         │
│  [Enter your SF address]                │
│                                         │
│  YOUR SUPERVISOR: Aaron Peskin (D3)     │
│  Recent votes: Housing ✓, Transit ✗     │
│                                         │
│  [Get updates about your district]      │
└─────────────────────────────────────────┘
```

**Value Exchange:** Address for highly personalized content

**Technical:** Address → district lookup (Civic API or local DB)

**Success Metric:** Addresses collected, district-specific email opens

---

## P2: Medium Impact, Build After P1

### 8. Referral Program

**Mechanic:** Share link → friend signs up → you move up waitlist

```
┌─────────────────────────────────────────┐
│  You're on the list! (#847 of 2,341)    │
│                                         │
│  Move up by inviting friends:           │
│  garryslist.com/join?ref=abc123         │
│                                         │
│  [Copy Link] [Share on X]               │
│                                         │
│  +1 referral = jump 10 spots            │
└─────────────────────────────────────────┘
```

**Success Metric:** Referral rate, K-factor

---

### 9. SMS Alerts

**Trigger:** Breaking local news only (1-2x/week max)

```
BREAKING: SF Mayor vetoes housing bill.
Full story: garryslist.com/veto
Reply STOP to unsubscribe
```

**Technical:** Twilio, phone number field in EmailSubscriber

**Success Metric:** SMS subscribers, click rate from SMS

---

### 10. Scroll-Triggered Topic Modals

**Trigger:** After 50% scroll on article

```
┌─────────────────────────────────────────┐
│  Quick question:                        │
│                                         │
│  "Does housing policy affect you?"      │
│                                         │
│  [Yes, directly] [Somewhat] [Not much]  │
└─────────────────────────────────────────┘
```

**Purpose:** Build interest profile, segment users

**Success Metric:** Response rate, profile completion

---

### 11. Garry's Direct Questions

**Variation of #10 with personal touch:**

```
┌─────────────────────────────────────────┐
│  [Garry photo]                          │
│                                         │
│  "What brought you to this article?"    │
│                                         │
│  [Issue affects me] [Saw on social]     │
│  [Just curious] [Type your own...]      │
└─────────────────────────────────────────┘
```

---

### 12. "I Voted" Social Sharing

**Timing:** Election day / week after

```
┌─────────────────────────────────────────┐
│  🗳️ I VOTED in SF!                      │
│                                         │
│  Issues I care about:                   │
│  #Housing #Transit #PublicSafety        │
│                                         │
│  [Share on X] [Share on Instagram]      │
└─────────────────────────────────────────┘
```

**Success Metric:** Shares, traffic on election day

---

## P3: Nice to Have / Experimental

### 13. Embeddable Widgets
Let other sites embed polls/headlines. Drives backlinks and traffic.

### 14. Guest Contributor Program
Verified members submit op-eds. Builds community but high moderation cost.

### 15. X/Twitter Reply Bot
Auto-reply to local politics discussions. Risk of being seen as spam.

### 16. Live Chat Sessions
Garry hosts "office hours" with real-time chat. High effort, unclear ROI.

### 17. Video Chat
Popup video calls with readers. Experimental, possibly creepy.

---

## Manual Growth Tactics (No Engineering Required)

### 18. Garry as "Reply Guy with Receipts"

**Concept:** Garry personally replies to X/Twitter conversations about Bay Area politics, dropping Garry's List links as evidence/context.

**How it works:**
```
@someone: "SF crime is out of control, what is the DA doing?"

@garrytan: "We tracked this. DA declined to prosecute 47% of
retail theft cases last quarter. Full breakdown with data:
garryslist.com/da-prosecution-rates"
```

**Why it works:**
- Authentic (it's you, not a bot)
- Adds value (receipts, not just opinions)
- Builds personal brand + site brand together
- High-intent audience (already discussing the topic)
- Free, starts immediately

**Tactics:**
- Search X for: "SF housing", "BART crime", "SF mayor", etc.
- Reply to threads with 10+ engagement (already viral)
- Always include a link with DATA, not just opinion
- Be helpful, not promotional ("Here's what we found...")
- Quote-tweet big accounts with your take + link

**Content to have ready:**
- DA prosecution rates post
- Housing approval tracker
- BART crime stats over time
- Supervisor voting records
- Prop explainers

**Time investment:** 30 min/day scrolling + replying

**Success signals:**
- Profile visits spike
- Followers on @garrytan grow
- Referral traffic from twitter.com in analytics
- People start tagging you for "receipts"

---

### 19. "Can I Get a Source?" Content Strategy

**Concept:** Write posts specifically designed to be the "source" people cite in arguments.

**Format:**
- Data-heavy
- Clear headline that answers a question
- Easy to link to
- Updated regularly

**Examples:**
```
"How many housing units did SF approve in 2024?"
→ garryslist.com/sf-housing-tracker-2024

"What's the BART crime rate?"
→ garryslist.com/bart-crime-stats

"How did my supervisor vote on housing?"
→ garryslist.com/supervisor-votes/housing
```

**Why it works:**
- People WANT sources for arguments
- You become the trusted citation
- SEO gold (question-based searches)
- Evergreen traffic

---

## Implementation Roadmap

### Week 1-2: Foundation
- [ ] `EmailSubscriber` model + admin view
- [ ] Email popup on article pages
- [ ] Basic homepage redesign (3-column layout)
- [ ] 4 card partials (hero, medium, mid, small)

### Week 3-4: Polish
- [ ] Inline email bar on homepage
- [ ] Mobile responsive layout
- [ ] Channel category tags
- [ ] Popup dismiss logic + localStorage

### Week 5-6: Engagement
- [ ] Weekly digest email setup
- [ ] Poll model + voting UI
- [ ] Shareable poll results with OG images

### Week 7-8: Election Features
- [ ] Election countdown widget
- [ ] Ballot guide pages
- [ ] "Remind me to vote" email capture
- [ ] District lookup

### Later
- Referral program
- SMS alerts
- Topic modals
- Embeddable widgets

---

## Success Metrics

| Metric | Current | Target (90 days) |
|--------|---------|------------------|
| Email subscribers | 0 | 5,000 |
| Popup conversion | N/A | 3-5% |
| Weekly digest open rate | N/A | 40%+ |
| Return visitor rate | ? | 30% |
| Poll participation | N/A | 500+/poll |

---

## Open Questions

1. How aggressive with popups? (one per session? per day?)
2. Require email before poll vote or after?
3. Weekly digest: manual curation or auto-generated?
4. District feature: SF-only first or Bay Area?