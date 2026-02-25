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
