defmodule GBrainWeb.Auth.SignupGateTest do
  @moduledoc """
  Permit/deny rules for new-account creation. The function is consumed
  by the OAuth callback and the email magic-link request endpoint;
  pin the truth table so future gate semantics don't regress.
  """

  use GBrain.DataCase, async: false

  alias GBrainWeb.Auth.SignupGate

  import GBrain.TestHelpers

  setup do
    prior_gates = Application.get_env(:gbrain, :gates, [])

    on_exit(fn ->
      Application.put_env(:gbrain, :gates, prior_gates)
    end)

    :ok
  end

  defp set_gates(gates), do: Application.put_env(:gbrain, :gates, gates)

  describe "permit_new_signup?/1" do
    test "nil → false (no email = no signup)" do
      refute SignupGate.permit_new_signup?(nil)
    end

    test ":closed gate inactive → permit anyone" do
      set_gates([])
      assert SignupGate.permit_new_signup?("anyone@example.com")
    end

    test ":closed gate active → deny strangers" do
      set_gates([:closed])
      refute SignupGate.permit_new_signup?("stranger@example.com")
    end

    test ":closed gate active → permit existing users (they already have an account)" do
      set_gates([:closed])
      user = user_fixture(email: "incumbent@example.com")

      assert SignupGate.permit_new_signup?(user.email)
    end

    test ":closed gate active + auto-approve match → permit" do
      set_gates([:closed])

      prior = Application.get_env(:gbrain, :waitlist_auto_approve, [])
      Application.put_env(:gbrain, :waitlist_auto_approve, ["*@overton.xyz"])
      on_exit(fn -> Application.put_env(:gbrain, :waitlist_auto_approve, prior) end)

      assert SignupGate.permit_new_signup?("anyone@overton.xyz")
      refute SignupGate.permit_new_signup?("stranger@example.com")
    end
  end
end
