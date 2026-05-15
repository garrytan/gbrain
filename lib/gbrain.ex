defmodule GBrain do
  @moduledoc """
  GBrain keeps the contexts that define your domain
  and business logic.

  Contexts are also responsible for managing your data, regardless
  if it comes from the database, an external API or others.
  """

  # Boundary: the contexts. GBrainWeb gets access to these; anything not
  # in `exports` can't be used from outside. GBrain.Infra is a nested
  # child boundary so web cannot reach into it directly.
  #
  # `Req` is listed in `deps` because `GBrain.Machines.http_*` (and a
  # handful of OAuth + billing modules at the parent level) drive HTTP
  # against external services directly. Application contexts under
  # `GBrain.Memories.*` / `GBrain.Harnesses.*` carve sub-boundaries
  # without `Req` in their deps so they can ONLY consume HTTP through
  # the `Machines.http_*` facade.
  use Boundary,
    deps: [Req],
    exports: [
      Abilities,
      Articles,
      Accounts,
      Accounts.EmailSignIn,
      Accounts.User,
      Mailer,
      AgentControl,
      Harnesses,
      Harnesses.AdminBus,
      Harnesses.Events,
      Harnesses.Harness,
      Harnesses.Entitlement,
      Harnesses.Lifecycle,
      Fleet,
      Fleet.BlastRadius,
      Fleet.Drift,
      Fleet.Recovery,
      Fleet.Stats,
      Fleet.Upgrades,
      Machines,
      Machines.Machine,
      Machines.Health,
      Machines.HealthTransition,
      Machines.FlyDetail,
      Machines.RecoveryAttempt,
      Machines.Transition,
      Memories,
      Memories.Memory,
      Memories.Entitlement,
      Memories.ExternalClient,
      Memories.MCPSessions,
      Memories.Pairing,
      Memories.TokenCache,
      HealthDerivation,
      HealthMonitor,
      Inference,
      Inference.Providers,
      Inference.Reports,
      Inference.Usage,
      Inference.Pricing,
      Content,
      Credentials,
      Secrets,
      Secrets.LoggerAlarm,
      Cron.Humanize,
      Customers,
      Docs.Brain,
      OpenClaw,
      OpenClaw.Credential,
      OpenClaw.Message,
      Orgs,
      Orgs.Org,
      Orgs.Membership,
      Orgs.JoinRequest,
      Orgs.InviteLink,
      Plans,
      RateLimit,
      Repo,
      Sources,
      RuntimeImages,
      Target,
      Target.Manifest,
      Targets.CLI,
      Vault,
      Waitlist,
      Wipe,
      Waitlist.Entry,
      Workers.DeleteHarness,
      Workers.DeleteMemory,
      Workers.DeleteOrg,
      Workers.ProvisionHarness,
      Workers.ProvisionMemory,
      Billing.Stripe,
      OAuth.Google
    ]
end
