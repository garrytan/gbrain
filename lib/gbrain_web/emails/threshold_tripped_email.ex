defmodule GBrainWeb.Emails.ThresholdTrippedEmail do
  @moduledoc """
  Internal ops alert: a harness's monthly inference spend crossed the
  configured threshold and the breaker auto-tripped. Goes to staff,
  not the customer. Plain text + minimal HTML so it renders in
  whatever inbox the operator reads.
  """

  import Swoosh.Email

  @doc """
  Build the alert.

    * `consumer_label` — human-friendly identity ("harness #42 (Acme Research)")
    * `spend_cents` — observed cumulative cents this window
    * `threshold_cents` — the cap that was crossed
    * `window_started_at` — first-of-month for the window (used as
      "since" copy in the body so the operator knows the time scope)
  """
  @spec build(
          String.t(),
          %{
            consumer_label: String.t(),
            spend_cents: integer(),
            threshold_cents: integer(),
            window_started_at: DateTime.t(),
            recovery_recipe: String.t()
          }
        ) :: Swoosh.Email.t()
  def build(to_email, attrs) do
    from_cfg = Application.get_env(:gbrain, :mail, [])
    from_name = Keyword.get(from_cfg, :from_name, "GBrain")
    from_address = Keyword.get(from_cfg, :from_address, "noreply@gbrain.io")

    new()
    |> to(to_email)
    |> from({from_name, from_address})
    |> subject(subject_line(attrs))
    |> text_body(plaintext(attrs))
    |> html_body(html(attrs))
  end

  defp subject_line(%{consumer_label: label, spend_cents: spend, threshold_cents: threshold}) do
    "[gbrain] inference shutoff: #{label} — #{format_dollars(spend)} exceeded #{format_dollars(threshold)}"
  end

  defp plaintext(attrs) do
    """
    Inference auto-shutoff tripped.

    Consumer: #{attrs.consumer_label}
    Window: since #{format_dt(attrs.window_started_at)} (UTC)
    Spend so far: #{format_dollars(attrs.spend_cents)}
    Threshold: #{format_dollars(attrs.threshold_cents)}

    The breaker is now armed — every further request from this
    consumer returns 429 until cleared.

    To inspect:
      #{attrs.recovery_recipe}

    To release the breaker (if intended):
      mix gbrain.harness.inference.clear_shutoff HARNESS=<id>
    """
  end

  defp html(attrs) do
    """
    <!doctype html>
    <html>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; line-height: 1.6; color: #1a1a1a; max-width: 560px; margin: 0 auto; padding: 32px 24px;">
        <p style="font-size: 18px; margin: 0 0 16px;">
          <strong>Inference auto-shutoff tripped.</strong>
        </p>
        <table style="border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 4px 12px 4px 0; color: #555;">Consumer</td><td style="padding: 4px 0;"><code>#{attrs.consumer_label}</code></td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #555;">Window</td><td style="padding: 4px 0;">since #{format_dt(attrs.window_started_at)} UTC</td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #555;">Spend</td><td style="padding: 4px 0;"><strong>#{format_dollars(attrs.spend_cents)}</strong></td></tr>
          <tr><td style="padding: 4px 12px 4px 0; color: #555;">Threshold</td><td style="padding: 4px 0;">#{format_dollars(attrs.threshold_cents)}</td></tr>
        </table>
        <p>The breaker is now armed — every further request from this consumer returns 429 until cleared.</p>
        <p style="margin: 0 0 8px; color: #555;">Inspect:</p>
        <pre style="background: #f4f4f4; padding: 12px; border-radius: 6px; font-size: 13px; overflow-x: auto;">#{attrs.recovery_recipe}</pre>
        <p style="margin: 16px 0 8px; color: #555;">Release the breaker (if intended):</p>
        <pre style="background: #f4f4f4; padding: 12px; border-radius: 6px; font-size: 13px; overflow-x: auto;">mix gbrain.harness.inference.clear_shutoff HARNESS=&lt;id&gt;</pre>
      </body>
    </html>
    """
  end

  defp format_dollars(cents) when is_integer(cents) do
    "$#{cents |> div(100)}.#{cents |> rem(100) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end

  defp format_dt(%DateTime{} = dt) do
    dt
    |> DateTime.truncate(:second)
    |> DateTime.to_iso8601()
  end
end
