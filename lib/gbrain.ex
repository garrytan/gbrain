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
  # `GBrain.Harnesses.*` carve sub-boundaries without `Req` in their
  # deps so they can ONLY consume HTTP through the `Machines.http_*`
  # facade.
  use Boundary,
    deps: [Req],
    exports: [
      Abilities,
      Articles,
      Branding.ImageGenerator,
      Branding.Plate,
      Branding.PlateJob,
      Branding.PlateStore,
      Branding.VariantCoalescer,
      Accounts,
      Accounts.AssumeToken,
      Accounts.EmailSignIn,
      Accounts.User,
      Mailer,
      AgentControl,
      Harnesses,
      Harnesses.AdminBus,
      Harnesses.Chat,
      Harnesses.Chats,
      Harnesses.Events,
      Harnesses.Harness,
      Harnesses.Entitlement,
      Harnesses.Lifecycle,
      Harnesses.Message,
      Harnesses.Messages,
      Harnesses.OpenClaw,
      Harnesses.OpenClaw.Credential,
      Harnesses.PendingRegistry,
      Fleet,
      Fleet.BlastRadius,
      Fleet.Drift,
      Fleet.Inventory,
      Fleet.Recovery,
      Fleet.Stats,
      Fleet.Upgrades,
      Gates.Token,
      Machines,
      Machines.Machine,
      Machines.Health,
      Machines.HealthTransition,
      Machines.FlyDetail,
      Machines.RecoveryAttempt,
      Machines.Transition,
      HealthDerivation,
      HealthMonitor,
      Inference,
      Inference.AttachmentsBackfill,
      Inference.Daily,
      Inference.Keys,
      Inference.Anthropic.Key,
      Inference.Anthropic.HarnessKey,
      Inference.Anthropic.Keys,
      Inference.OpenAI.Key,
      Inference.OpenAI.HarnessKey,
      Inference.OpenAI.Keys,
      Inference.Providers,
      Inference.Reports,
      Inference.Usage,
      Inference.Pricing,
      Content,
      Credentials,
      Credits,
      Credits.AllowancePeriod,
      Credits.CreditTransaction,
      Credits.StripeWebhookEvent,
      Secrets,
      Secrets.LoggerAlarm,
      Cron.Humanize,
      Customers,
      Docs.Brain,
      Orgs,
      Orgs.Org,
      Orgs.Membership,
      Orgs.JoinRequest,
      Orgs.InviteLink,
      Plans,
      Promos,
      Promos.PromoLink,
      RateLimit,
      Repo,
      RuntimeImages,
      Target,
      Target.Manifest,
      Targets.CLI,
      Vault,
      Waitlist,
      Wipe,
      Waitlist.Entry,
      Workers.AutoRechargeOrg,
      Workers.DeleteHarness,
      Workers.DeleteOrg,
      Workers.MeteringReconcile,
      Workers.ProvisionHarness,
      Billing.Stripe,
      Billing.StripeSignature,
      OAuth.Google
    ]
end
