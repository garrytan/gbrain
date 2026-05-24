defmodule GBrain.Emails.HarnessProvisionedEmail do
  @moduledoc """
  Sent once a customer's brain has finished provisioning (machine +
  volume are up). CCs `everybody@overton.xyz` so the team sees every
  paid signup as it happens — manual revenue dashboard until we wire
  one up.

  Triggered from `GBrain.Workers.ProvisionHarness` after the adapter
  reports a running machine. That placement is intentional:

    * Race-free across the checkout success-URL ↔ Stripe webhook
      pair. Either path can finalize the harness row, but only one
      worker job ever runs and it sends exactly once.
    * Email goes out when the brain actually exists, not at the
      moment the customer's browser happened to land on the success
      page (which the webhook usually beats anyway).
    * Demo / comp / admin-provisioned brains skip — the worker only
      sends when the entitlement carries a `stripe_subscription_id`.
  """

  import Swoosh.Email

  @internal_cc "everybody@overton.xyz"

  @spec build(String.t(), %{
          harness_name: String.t(),
          workspace_url: String.t()
        }) :: Swoosh.Email.t()
  def build(to_email, %{harness_name: harness_name, workspace_url: workspace_url}) do
    from_cfg = Application.get_env(:gbrain, :mail, [])
    from_name = Keyword.get(from_cfg, :from_name, "GBrain")
    from_address = Keyword.get(from_cfg, :from_address, "noreply@gbrain.io")

    new()
    |> to(to_email)
    |> cc(@internal_cc)
    |> from({from_name, from_address})
    |> subject("Your gbrain is spinning up")
    |> text_body(plaintext(harness_name, workspace_url))
    |> html_body(html(harness_name, workspace_url))
  end

  defp plaintext(harness_name, workspace_url) do
    """
    Thanks for signing up.

    Your agent (#{harness_name}) is provisioning now. Give it a
    minute, then open your workspace:

    #{workspace_url}

    From there you can chat with it, point it at sources, and put it
    to work.

    — gbrain
    """
  end

  defp html(harness_name, workspace_url) do
    """
    <p>Thanks for signing up.</p>
    <p>Your agent (<strong>#{harness_name}</strong>) is provisioning
    now. Give it a minute, then open your workspace:</p>
    <p><a href="#{workspace_url}">#{workspace_url}</a></p>
    <p>From there you can chat with it, point it at sources, and put
    it to work.</p>
    <p>— gbrain</p>
    """
  end
end
