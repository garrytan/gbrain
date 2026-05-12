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
  use Boundary,
    deps: [],
    exports: [
      Abilities,
      Accounts,
      Accounts.User,
      AgentControl,
      Harnesses,
      Harnesses.AdminBus,
      Harnesses.Events,
      Harnesses.Harness,
      Harnesses.Entitlement,
      Harnesses.Lifecycle,
      Fleet,
      Fleet.Recovery,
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
      Net.TenantHTTP,
      HealthDerivation,
      HealthMonitor,
      Inference,
      Inference.Providers,
      Inference.Reports,
      Inference.Usage,
      Inference.Pricing,
      Channels,
      Content,
      Credentials,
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
