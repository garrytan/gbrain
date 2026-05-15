defmodule GBrainWeb.Emails.SignInEmail do
  @moduledoc """
  The magic-link email. Plain text + minimal HTML. No images, no
  tracking pixels — the link is the only thing the recipient acts on.
  """

  import Swoosh.Email

  @doc """
  Build the email. The link must be a full URL (the controller builds
  it with verified_routes + `Endpoint.url/0`).
  """
  @spec build(String.t(), String.t(), keyword()) :: Swoosh.Email.t()
  def build(to_email, link, opts \\ []) do
    expires_minutes = Keyword.get(opts, :expires_minutes, 15)
    from_cfg = Application.get_env(:gbrain, :mail, [])
    from_name = Keyword.get(from_cfg, :from_name, "GBrain")
    from_address = Keyword.get(from_cfg, :from_address, "noreply@gbrain.xyz")

    new()
    |> to(to_email)
    |> from({from_name, from_address})
    |> subject("Sign in to GBrain")
    |> text_body(plaintext(link, expires_minutes))
    |> html_body(html(link, expires_minutes))
  end

  defp plaintext(link, expires_minutes) do
    """
    Sign in to GBrain.

    Click the link below to finish signing in. This link only works in
    the browser you requested it from, and expires in #{expires_minutes} minutes.

    #{link}

    If you didn't request this, you can ignore this email — no account
    will be created.
    """
  end

  defp html(link, expires_minutes) do
    """
    <!doctype html>
    <html>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height: 1.6; color: #1a1a1a; max-width: 520px; margin: 0 auto; padding: 32px 24px;">
        <p style="font-size: 18px; margin: 0 0 16px;">Sign in to GBrain.</p>
        <p style="margin: 0 0 24px;">
          Click the button below to finish signing in. This link only
          works in the browser you requested it from, and expires in
          #{expires_minutes} minutes.
        </p>
        <p style="margin: 0 0 24px;">
          <a href="#{link}" style="background: #1a1a1a; color: #fff; text-decoration: none; padding: 12px 20px; border-radius: 8px; display: inline-block;">Sign in</a>
        </p>
        <p style="margin: 0 0 8px; color: #555; font-size: 14px;">Or paste this link into the browser tab where you requested it:</p>
        <p style="margin: 0 0 24px; word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #555;">
          #{link}
        </p>
        <p style="margin: 0; color: #888; font-size: 13px;">
          If you didn't request this, you can ignore this email — no
          account will be created.
        </p>
      </body>
    </html>
    """
  end
end
