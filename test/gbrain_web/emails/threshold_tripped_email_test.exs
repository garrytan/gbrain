defmodule GBrainWeb.Emails.ThresholdTrippedEmailTest do
  use ExUnit.Case, async: true

  alias GBrainWeb.Emails.ThresholdTrippedEmail

  defp attrs(overrides \\ %{}) do
    Map.merge(
      %{
        consumer_label: "harness #42",
        spend_cents: 12_345,
        threshold_cents: 10_000,
        window_started_at: ~U[2026-05-01 00:00:00.000000Z],
        recovery_recipe: "mix gbrain.harness.inference.usage HARNESS=42"
      },
      overrides
    )
  end

  test "subject names the consumer, observed spend, and threshold" do
    email = ThresholdTrippedEmail.build("staff@overton.xyz", attrs())

    assert email.subject ==
             "[gbrain] inference shutoff: harness #42 — $123.45 exceeded $100.00"
  end

  test "to address is exactly the value passed in (no implicit cc)" do
    email = ThresholdTrippedEmail.build("staff@overton.xyz", attrs())
    assert [{_, "staff@overton.xyz"}] = email.to
    assert email.cc in [nil, []]
    assert email.bcc in [nil, []]
  end

  test "plaintext body has the recovery + release recipes" do
    email = ThresholdTrippedEmail.build("staff@overton.xyz", attrs())

    assert email.text_body =~ "mix gbrain.harness.inference.usage HARNESS=42"
    assert email.text_body =~ "mix gbrain.harness.inference.clear_shutoff HARNESS=<id>"
    assert email.text_body =~ "harness #42"
    assert email.text_body =~ "$123.45"
    assert email.text_body =~ "$100.00"
  end

  test "html body has the same recipes + a visible threshold-tripped indicator" do
    email = ThresholdTrippedEmail.build("staff@overton.xyz", attrs())

    assert email.html_body =~ "Inference auto-shutoff tripped"
    assert email.html_body =~ "mix gbrain.harness.inference.usage HARNESS=42"
    assert email.html_body =~ "$123.45"
  end

  test "single-cent values pad properly (no $5.5 bug)" do
    email =
      ThresholdTrippedEmail.build(
        "staff@overton.xyz",
        attrs(%{spend_cents: 505, threshold_cents: 500})
      )

    assert email.subject =~ "$5.05 exceeded $5.00"
  end
end
