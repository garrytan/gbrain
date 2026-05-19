defmodule GBrain.Billing.StripeStub do
  @moduledoc """
  Test-only stand-in for `GBrain.Billing.Stripe`. Wire in via
  `Application.put_env(:gbrain, :stripe_module, __MODULE__)` and arm
  the next response with `expect/2`. Captures call args so the test
  can assert on what callers passed.

  State lives in an ETS table (`:stripe_stub`) so workers and other
  processes spawned by the test (e.g. Oban executor) see the same
  expectations — Process-dict state wouldn't cross those boundaries.

  Only stubs the functions checkout/auto-recharge controllers reach
  for. Anything else raises — failing loud beats silently returning
  bogus data.
  """

  @table :stripe_stub

  defp table do
    case :ets.whereis(@table) do
      :undefined -> :ets.new(@table, [:named_table, :public, :duplicate_bag])
      _ -> @table
    end
  end

  @doc """
  Arm a fake response for the next call to `fun`. Pop'd in FIFO order
  so successive expectations are exercised in sequence within a test.

      StripeStub.expect(:create_credit_pack_checkout_session,
        {:ok, %{session_id: "cs_test_abc", url: "https://checkout.stripe.com/x"}})
  """
  def expect(fun, response) when is_atom(fun) do
    seq = :erlang.unique_integer([:monotonic, :positive])
    :ets.insert(table(), {{:queue, fun}, {seq, response}})
    :ok
  end

  @doc "Calls captured for `fun`, in call order."
  def calls(fun) when is_atom(fun) do
    table()
    |> :ets.match_object({{:call, fun}, :_})
    |> Enum.map(fn {{:call, _}, {_seq, args}} -> args end)
  end

  @doc "Clear all queued responses and recorded calls."
  def reset do
    if :ets.whereis(@table) != :undefined do
      :ets.delete_all_objects(@table)
    else
      table()
    end

    :ok
  end

  # ── Stubbed functions ────────────────────────────────────────────

  def create_credit_pack_checkout_session(org_id, opts) do
    record(:create_credit_pack_checkout_session, {org_id, opts})
    pop(:create_credit_pack_checkout_session)
  end

  def retrieve_checkout_session(session_id) do
    record(:retrieve_checkout_session, {session_id})
    pop(:retrieve_checkout_session)
  end

  def ensure_price(plan) do
    record(:ensure_price, {plan})
    pop(:ensure_price)
  end

  def create_checkout_session(price_id, opts) do
    record(:create_checkout_session, {price_id, opts})
    pop(:create_checkout_session)
  end

  def create_off_session_credit_pack_intent(customer_id, org_id, bucket_key) do
    record(:create_off_session_credit_pack_intent, {customer_id, org_id, bucket_key})
    pop(:create_off_session_credit_pack_intent)
  end

  # ── Internals ────────────────────────────────────────────────────

  defp record(fun, args) do
    seq = :erlang.unique_integer([:monotonic, :positive])
    :ets.insert(table(), {{:call, fun}, {seq, args}})
  end

  defp pop(fun) do
    key = {:queue, fun}
    entries = :ets.match_object(table(), {key, :_}) |> Enum.sort_by(fn {_, {seq, _}} -> seq end)

    case entries do
      [{^key, {_seq, response}} = first | _] ->
        :ets.delete_object(table(), first)
        response

      [] ->
        raise "StripeStub: no queued response for #{fun}; arm one with StripeStub.expect/2"
    end
  end
end
