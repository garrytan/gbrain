defmodule GBrainWeb.Emails.HarnessProvisionedEmailTest do
  use ExUnit.Case, async: false

  alias GBrainWeb.Emails.HarnessProvisionedEmail

  setup do
    prior = Application.get_env(:gbrain, :mail, [])

    Application.put_env(:gbrain, :mail,
      from_name: "GBrain Test",
      from_address: "noreply@test.example"
    )

    on_exit(fn -> Application.put_env(:gbrain, :mail, prior) end)
    :ok
  end

  describe "build/2" do
    test "to/cc/from/subject + harness name + workspace URL in both bodies" do
      email =
        HarnessProvisionedEmail.build("buyer@example.com", %{
          harness_name: "Civic Watch",
          workspace_url: "https://gbrain.io/workspace/harnesses/42/chats"
        })

      assert email.to == [{"", "buyer@example.com"}]
      # Internal CC for team visibility — pin so a refactor doesn't
      # silently drop it.
      assert email.cc == [{"", "everybody@overton.xyz"}]
      assert email.from == {"GBrain Test", "noreply@test.example"}
      assert email.subject == "Your gbrain is spinning up"

      assert email.text_body =~ "Civic Watch"
      assert email.text_body =~ "https://gbrain.io/workspace/harnesses/42/chats"
      assert email.html_body =~ "Civic Watch"
      assert email.html_body =~ "https://gbrain.io/workspace/harnesses/42/chats"
    end

    test "defaults when :gbrain :mail config is missing" do
      Application.delete_env(:gbrain, :mail)

      email =
        HarnessProvisionedEmail.build("a@example.com", %{
          harness_name: "x",
          workspace_url: "https://x/y"
        })

      assert email.from == {"GBrain", "noreply@gbrain.io"}
    end
  end
end
