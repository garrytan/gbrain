---
title: Watch government meetings
subtitle: One cityʼs agendas, summarized for your team, every week.
tagline: Never miss the meeting that matters.
ornament: "▣"
time_to_first_value: this weekʼs agenda cycle
audience: team
required_channels:
  - email_out
---

# The meeting finder your team didnʼt know it needed

City councils, planning commissions, boards of supervisors, school
boards — the stuff that matters often shows up on an agenda a week
before the vote. This ability keeps your team in front of it.

## What it does

- Crawls the meeting portals your team watches (SF Board of
  Supervisors, SF Planning Commission, SFMTA, and any town, port, or
  district site you add).
- Pulls agendas, minutes, and supporting documents as theyʼre posted.
- Summarizes each meeting into a short brief — whatʼs being decided,
  whoʼs sponsoring it, what the staff recommendation is.
- Flags items that match what your team told it to care about:
  zoning, procurement, specific contractors, named officials, keywords.
- Sends a digest to the team members who signed up for the topic.

## The reveal

A planning commission posts an agenda Thursday night. Friday morning,
your editor has a two-paragraph summary of the three items worth
covering and links to the supporting PDFs — already in their inbox,
already triaged by topic.

## What it doesnʼt do

No editorial opinion. No speculation about how a vote will go. It tells
you whatʼs on the agenda and what the documents actually say; you
decide whatʼs worth writing about.

## Configuration

- **Watched portals:** list of URLs the agent should crawl. Team
  members can add/remove.
- **Topics of interest:** keywords, neighborhoods, or named entities
  that trigger a findings alert.
- **Digest schedule:** when and to whom the weekly summary goes.

## Triggers

Runs on a weekday morning cron by default (agent crawls each watched
portal, summarizes new agendas/minutes). Teams can add one-off triggers
— e.g. "catch me up on Planning Commission since last Tuesday."
