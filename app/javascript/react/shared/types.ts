// Shared types across review components (DigestReviewer, InboxQueue, MembershipReviewer)

export interface SocialConnection {
  provider: string;
  username: string | null;
  profile_url: string | null;
  verified?: boolean;
}

export interface Memory {
  category: string;
  content: string;
}

export interface ScreeningFlag {
  category: string;
  severity: string;
  detail: string;
}

// Shared types for admin bookmark/posting features

export interface BookmarkFolder {
  id: number;
  name: string;
}

export interface AdminUser {
  id: number;
  name: string;
}

export interface EligiblePoster {
  id: number;
  name: string;
  username: string;
  avatar_url: string | null;
}
