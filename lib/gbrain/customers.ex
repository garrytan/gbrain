defmodule GBrain.Customers do
  @moduledoc """
  Stripe customers — a thin link from a user to their Stripe Customer.

  Most users won't have a Customer record. The row is created the first
  time a user pays for something. Treat anything beyond
  `stripe_customer_id` as a Stripe-side concern (email, payment method,
  address) — query Stripe when you need it.
  """

  alias GBrain.Repo
  alias GBrain.Customers.Customer
  alias GBrain.Accounts.User

  @spec get_for_user(User.t() | integer()) :: Customer.t() | nil
  def get_for_user(%User{id: user_id}), do: get_for_user(user_id)

  def get_for_user(user_id) when is_integer(user_id),
    do: Repo.get_by(Customer, user_id: user_id)

  @spec get(integer()) :: Customer.t() | nil
  def get(id) when is_integer(id), do: Repo.get(Customer, id)

  @doc """
  Idempotent. Returns the user's existing Customer row, or creates one
  with the given Stripe customer id if none exists. Caller is
  responsible for creating the actual Stripe Customer object before
  passing the id in.
  """
  @spec ensure_for_user(User.t(), String.t()) ::
          {:ok, Customer.t()} | {:error, Ecto.Changeset.t()}
  def ensure_for_user(%User{} = user, stripe_customer_id) when is_binary(stripe_customer_id) do
    case get_for_user(user) do
      %Customer{} = existing ->
        {:ok, existing}

      nil ->
        %{user_id: user.id, stripe_customer_id: stripe_customer_id}
        |> Customer.changeset()
        |> Repo.insert()
    end
  end
end
