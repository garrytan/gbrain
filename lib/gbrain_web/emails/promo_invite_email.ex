defmodule GBrainWeb.Emails.PromoInviteEmail do
  @moduledoc """
  Outbound invite that hands a recipient their single-use promo URL.
  Plain text + minimal HTML. The URL is the only thing the recipient
  acts on; no buttons that look identical to ad-clicks.
  """

  import Swoosh.Email

  @doc """
  Build the email.

    * `to_email`   — the recipient
    * `url`        — full https URL of the form `<host>/gratis/<token>`
    * `trial_days` — used in body copy ("14-day trial")
  """
  @spec build(String.t(), String.t(), pos_integer()) :: Swoosh.Email.t()
  def build(to_email, url, trial_days) do
    from_cfg = Application.get_env(:gbrain, :mail, [])
    from_name = Keyword.get(from_cfg, :from_name, "GBrain")
    from_address = Keyword.get(from_cfg, :from_address, "noreply@gbrain.io")

    new()
    |> to(to_email)
    |> from({from_name, from_address})
    |> subject("Your gbrain trial link")
    |> text_body(plaintext(url, trial_days))
    |> html_body(html(url, trial_days))
  end

  defp plaintext(url, trial_days) do
    """
    You're invited to gbrain.

    Click the link below to set up your brain. This link is yours and
    can only be used once. It comes with a #{trial_days}-day trial; you
    bring your own Anthropic or OpenAI key so inference costs stay on
    your account.

    #{url}

    If you didn't expect this, you can ignore it — no account will be
    created.
    """
  end

  defp html(url, trial_days) do
    """
    <!doctype html>
    <html>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height: 1.6; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 32px 24px;">
        <p style="font-size: 18px; margin: 0 0 16px;">You're invited to gbrain.</p>
        <p style="margin: 0 0 24px;">
          Click the button below to set up your brain. This link is
          yours and can only be used once. It comes with a #{trial_days}-day
          trial; you bring your own Anthropic or OpenAI key so inference
          costs stay on your account.
        </p>
        <p style="margin: 0 0 24px;">
          <a href="#{url}" style="background: #1a1a1a; color: #fff; text-decoration: none; padding: 12px 20px; border-radius: 8px; display: inline-block;">Set up your brain</a>
        </p>
        <p style="margin: 0 0 8px; color: #555; font-size: 14px;">Or paste this link into a browser:</p>
        <p style="margin: 0 0 24px; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #555;">
          #{url}
        </p>
        <p style="margin: 0; color: #888; font-size: 13px;">
          If you didn't expect this, you can ignore it — no account
          will be created.
        </p>
      </body>
    </html>
    """
  end
end
