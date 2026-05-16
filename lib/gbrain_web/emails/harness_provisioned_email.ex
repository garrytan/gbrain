defmodule GBrainWeb.Emails.HarnessProvisionedEmail do
  @moduledoc """
  Sent when a customer completes Stripe checkout and we kick off
  provisioning. CCs `everybody@overton.xyz` so the team sees every
  signup as it happens — manual revenue dashboard until we wire one
  up.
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
