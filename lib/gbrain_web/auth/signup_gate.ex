defmodule GBrainWeb.Auth.SignupGate do
  @moduledoc """
  Hard allow-list for *new* account creation on a target. Distinct from
  the `:waitlist` gate, which lets new users sign in and queues them on
  a waitlist they can wait their turn on. The `:closed` gate refuses
  account creation outright — no waitlist, no form, just a screen
  ([`GBrainWeb.Auth.ClosedController`](closed_controller.ex)).

  Used today to keep staging from accepting random signups while keeping
  it usable for the team and invited partners. Could equally well front
  a "maintenance" or "site at capacity" posture.

  ## Where this is enforced

  The check runs inside the auth controllers, not as an HTTP pipeline
  plug, because OAuth callbacks have to stay reachable to consume
  Google's `?code=`. We need the email in hand before deciding.

    * `GBrainWeb.Auth.OAuthController.google_callback/2` — sign-in path
      (not the link-an-additional-account path; link only widens an
      existing account).
    * `GBrainWeb.Auth.EmailController.request/2` — before sending the
      magic-link email.

  When `permit_new_signup?/1` returns `false` those controllers render
  the closed page instead of attempting `Accounts.sign_in_with_*`.

  ## Logic

  Permitted (in order):

    1. `:closed` gate isn't active on the current target → always permit.
    2. The email already belongs to a user → permit (existing accounts
       sign in normally; the gate is about *creation*, not access).
    3. The email matches a `:waitlist_auto_approve` pattern from the
       target manifest → permit. Sharing that key with `:waitlist` means
       one allow-list spans both gate semantics; if a target needs them
       different, split the keys later.

  Otherwise → deny.
  """

  alias GBrain.{Accounts, Target, Waitlist}

  @doc """
  Returns `true` if the email is allowed to create a new account on
  the current target. Existing users always pass.
  """
  @spec permit_new_signup?(String.t() | nil) :: boolean()
  def permit_new_signup?(nil), do: false

  def permit_new_signup?(email) when is_binary(email) do
    cond do
      not Target.gate?(:closed) -> true
      Accounts.get_user_by_email(email) -> true
      Waitlist.auto_approve_match?(email) -> true
      true -> false
    end
  end
end
