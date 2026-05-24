defmodule GBrain.Workers.ProvisionHarness do
  @moduledoc """
  Provisions a brain's compute via the configured `MachineAdapter`.

  Triggered after a successful Stripe checkout: the success handler
  creates the `brains` row and the `brain_entitlements` row, then
  enqueues this worker. The actual `MachineAdapter.create_volume/2 +
  create_machine/2` happens here so the success-page response stays
  fast.

  Idempotent: if the brain already has a running machine, this is a
  no-op. Failures leave the machine row in `degraded` so an operator
  can re-enqueue.

  ## Customer "your gbrain is up" email

  On a successful first provision, the worker fires the customer
  welcome email (and CCs the team distribution list). Used to live in
  `CheckoutController.success/2` but that path only fires when the
  user lands on `/checkout/success` *first* — a race the Stripe
  webhook usually wins, in which case the user never got the email.
  Moving the trigger here makes it race-free: both finalize-paths
  (controller redirect + webhook fallback) enqueue this worker, so
  the email always fires exactly once per real purchase.

  Demo / admin-provisioned brains have no `stripe_subscription_id`
  on their entitlement, which is how we tell a paid signup from a
  comp grant; the email only sends for paid signups.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  require Logger

  alias GBrain.Accounts
  alias GBrain.Harnesses
  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Machines.Machine
  alias GBrain.Emails.HarnessProvisionedEmail
  alias GBrain.Orgs

  @doc """
  Enqueue a provisioning job for `harness`. Lives on the worker (not
  on the `Harnesses` context) so the context doesn't reference the
  worker module — that back-edge is what would otherwise put
  `Harnesses` and `Workers.ProvisionHarness` in a compile-time cycle.
  """
  @spec enqueue(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue(%Harness{id: harness_id}) do
    %{"harness_id" => harness_id}
    |> __MODULE__.new()
    |> Oban.insert()
  end

  @doc """
  Wipe the machine + adapter resources and re-enqueue. Lives here for
  the same cycle-avoidance reason as `enqueue/1`.
  """
  @spec reset(Harness.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def reset(%Harness{} = harness) do
    GBrain.Harnesses.Events.log(harness, "[reset] destroying current machine…")
    _ = Harnesses.destroy_machine(harness)
    GBrain.Harnesses.Events.log(harness, "[reset] re-enqueuing provisioning")
    enqueue(harness)
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: %{"harness_id" => harness_id}}) do
    case Harnesses.get(harness_id) do
      nil ->
        {:error, "brain #{harness_id} not found"}

      %Harness{} = harness ->
        case Harnesses.current_machine(harness) do
          %Machine{status: :running} ->
            :ok

          _ ->
            case Harnesses.provision(harness) do
              {:ok, %Machine{}} ->
                # Out-of-band one-shot probe so the chat composer
                # un-bouncers within seconds of provision rather than
                # at the next monitor tick (up to 30s later).
                _ = GBrain.HealthMonitor.probe_now({:harness, harness.id})
                send_provisioned_email(harness)
                :ok

              {:error, reason} ->
                {:error, inspect(reason)}
            end
        end
    end
  end

  # Customer welcome email, CC'd to the team distribution list. Only
  # sends for paid signups (entitlement has a stripe_subscription_id).
  # Resend/Finch failures log here and don't fail the worker — the
  # job already succeeded (machine is up), email failure shouldn't
  # cost a retry of provisioning.
  defp send_provisioned_email(%Harness{} = harness) do
    case real_purchase_payor(harness) do
      nil ->
        :ok

      {user, payor_email} ->
        result =
          payor_email
          |> HarnessProvisionedEmail.build(%{
            harness_name: harness.name,
            workspace_url: workspace_url_for(harness)
          })
          |> GBrain.Mailer.deliver()

        case result do
          {:ok, _} ->
            :ok

          {:error, reason} ->
            Logger.error(
              "[provisioner] welcome-email delivery failed " <>
                "(harness=#{harness.id}, to=#{payor_email}, payor=#{user.id}): " <>
                inspect(reason)
            )

            :ok
        end
    end
  end

  # Returns `{user, email}` for the org's payor IF this brain came from
  # a real Stripe purchase, otherwise `nil`. Used to gate the welcome
  # email: comp / demo / admin-provisioned brains have an entitlement
  # with `nil` stripe_subscription_id and shouldn't get the email.
  defp real_purchase_payor(%Harness{} = harness) do
    with %Entitlement{stripe_subscription_id: sub_id} when is_binary(sub_id) <-
           GBrain.Repo.get_by(Entitlement, harness_id: harness.id),
         %Orgs.Org{payor_user_id: payor_id} when is_integer(payor_id) <-
           Orgs.get(harness.org_id),
         %{email: email} = user when is_binary(email) <- Accounts.get_user(payor_id) do
      {user, email}
    else
      _ -> nil
    end
  end

  # Builds the workspace URL for a harness's chat page. Reads the
  # mothership's public base URL from `:gbrain, :public_base_url` —
  # set per-target in `runtime.exs`. Kept in the GBrain namespace so
  # the boundary check stays happy (workers can't reference
  # `GBrainWeb.Endpoint` directly).
  defp workspace_url_for(%Harness{id: id}) do
    base = Application.get_env(:gbrain, :public_base_url) || "http://localhost:4300"
    base <> "/workspace/harnesses/#{id}/chats"
  end
end
