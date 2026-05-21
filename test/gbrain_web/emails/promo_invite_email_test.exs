defmodule GBrainWeb.Emails.PromoInviteEmailTest do
  @moduledoc """
  Promo invitation email — text + minimal HTML, the URL the
  recipient acts on plus the trial-length copy. Pin both bodies so
  a copy edit doesn't silently drop the URL or the trial number.
  """

  use ExUnit.Case, async: false

  alias GBrainWeb.Emails.PromoInviteEmail

  setup do
    prior = Application.get_env(:gbrain, :mail, [])

    Application.put_env(:gbrain, :mail,
      from_name: "GBrain Test",
      from_address: "noreply@test.example"
    )

    on_exit(fn -> Application.put_env(:gbrain, :mail, prior) end)
    :ok
  end

  describe "build/3" do
    test "addresses, sender, subject, and both bodies" do
      email =
        PromoInviteEmail.build(
          "invitee@example.com",
          "https://gbrain.io/gratis/abc123",
          14
        )

      assert email.to == [{"", "invitee@example.com"}]
      assert email.from == {"GBrain Test", "noreply@test.example"}
      assert email.subject == "Your gbrain trial link"

      assert email.text_body =~ "https://gbrain.io/gratis/abc123"
      assert email.text_body =~ "14-day trial"
      assert email.html_body =~ "https://gbrain.io/gratis/abc123"
      # The HTML body wraps "14-day" across a line break in the
      # template's literal whitespace — match loosely.
      assert email.html_body =~ ~r/14-day\s+trial/
    end

    test "trial_days value flows into the copy verbatim" do
      email =
        PromoInviteEmail.build(
          "x@example.com",
          "https://gbrain.io/gratis/whatever",
          30
        )

      assert email.text_body =~ "30-day trial"
      assert email.html_body =~ ~r/30-day\s+trial/
    end

    test "from_name + from_address default when config is missing" do
      Application.delete_env(:gbrain, :mail)

      email = PromoInviteEmail.build("a@example.com", "https://x/y", 7)
      assert email.from == {"GBrain", "noreply@gbrain.io"}
    end
  end
end
