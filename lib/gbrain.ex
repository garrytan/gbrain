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
      Harnesses.AgentPresence,
      Harnesses.Harness,
      Harnesses.Entitlement,
      Harnesses.Lifecycle,
      Harnesses.Machine,
      Harnesses.MachineFlyDetail,
      Harnesses.MachineTransition,
      Harnesses.Health,
      Harnesses.HealthTransition,
      Memories,
      Memories.Memory,
      Memories.Entitlement,
      Memories.Machine,
      Memories.MachineFlyDetail,
      Memories.ExternalClient,
      Memories.Pairing,
      Memories.Health,
      Memories.HealthTransition,
      HealthDerivation,
      HealthRecovery,
      HealthMonitor,
      Channels,
      Content,
      Credentials,
      Cron.Humanize,
      Customers,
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
      Billing.Stripe,
      OAuth.Google
    ]
end
