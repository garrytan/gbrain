---
title: Blocks
layout: docs
---

# Blocks

![Blocks Admin](/admin/docs/images/admin-blocks.png)

Block malicious users, IPs, and devices to protect the platform from abuse.

## Block Types

### IP Blocks
Block traffic from specific IP addresses.
- Use for: Spam, brute force attempts, known bad actors
- Effect: Requests from IP are rejected

### Device Blocks
Block specific device fingerprints.
- Use for: Users evading bans with new accounts
- Effect: Device cannot access the site

### Identity Blocks
Block specific user identities.
- Use for: Verified bad actors
- Effect: Prevents account creation

## Creating Blocks

### Quick Block from User Profile
1. Open user profile
2. Click "Block"
3. Select block types:
   - Block user account
   - Block device
   - Block IP
4. Add reason
5. Confirm

### Manual Block
1. Go to **Admin > System > Blocks**
2. Choose block type tab
3. Click "Add Block"
4. Enter details
5. Save

## Block Dashboard

Access via **Admin > System > Blocks**

Shows:
- Active blocks count
- Recent blocks
- Block by type breakdown

### Reviewing Blocks
Each block shows:
- Target (IP, device ID, or identity)
- Reason
- Created date
- Created by (admin)

### Removing Blocks
1. Find the block
2. Click "Remove"
3. Confirm

## Cascade Blocking

When blocking a user, you can cascade to block their:
- All known IPs
- All known devices
- Associated accounts

This prevents evasion through new accounts.
