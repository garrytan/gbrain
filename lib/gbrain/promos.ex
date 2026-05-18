defmodule GBrain.Promos do
  use Boundary,
    deps: [GBrain],
    exports: [PromoLink]

  @moduledoc """
  Per-person comp / trial links. Each `PromoLink` row is a unique,
  hard-to-guess URL the operator hands to one specific person; they
  click it, sign in, and the redemption flow provisions a customer-key
  harness with a `trial_ends_at` timestamp `trial_days` out from
  now.

  Single-use by design: once `redeemed_by_user_id` is set, the URL
  no longer provisions; subsequent visits redirect the original
  redeemer to the harness they got.

  Tokens are 32 bytes of `crypto.strong_rand_bytes/1`, URL-encoded
  to ~43 chars — same shape and entropy as our other capability
  tokens.
  """

  alias GBrain.Promos.PromoLink
  alias GBrain.Repo

  import Ecto.Query

  @token_byte_length 32

  @doc """
  Mint a new link for an operator to hand out. Returns the row;
  caller composes the URL from `link.token`. `attrs["plan_id"]`
  picks which `priv/plans/<plan_id>/plan.md` the redeemer is
  entitled to (typically `bring-your-own-key` for free distribution).
  """
  @spec mint(map()) :: {:ok, PromoLink.t()} | {:error, Ecto.Changeset.t()}
  def mint(attrs) do
    attrs
    |> Map.put("token", generate_token())
    |> PromoLink.create_changeset()
    |> Repo.insert()
  end

  @doc "Look up a link by token. Returns nil for unknown tokens."
  @spec get_by_token(String.t()) :: PromoLink.t() | nil
  def get_by_token(token) when is_binary(token) and token != "" do
    Repo.get_by(PromoLink, token: token)
  end

  def get_by_token(_), do: nil

  @doc "Look up a link by id. Returns nil if not found."
  @spec get(integer()) :: PromoLink.t() | nil
  def get(id) when is_integer(id), do: Repo.get(PromoLink, id)

  @doc """
  Every minted promo link, newest first. Used by the ministry index
  to show what's outstanding + already redeemed.
  """
  @spec list_all() :: [PromoLink.t()]
  def list_all do
    from(p in PromoLink,
      order_by: [desc: p.inserted_at],
      preload: [:redeemed_by]
    )
    |> Repo.all()
  end

  @doc """
  Mark the link as redeemed by `user`. Atomic — only succeeds if
  the link hasn't been claimed yet. Returns `:already_redeemed` if
  the link is already claimed (by anyone, including this same
  user).
  """
  @spec mark_redeemed(PromoLink.t(), GBrain.Accounts.User.t()) ::
          {:ok, PromoLink.t()} | {:already_redeemed, PromoLink.t()} | {:error, term()}
  def mark_redeemed(%PromoLink{redeemed_at: %DateTime{}} = link, _user) do
    {:already_redeemed, link}
  end

  def mark_redeemed(%PromoLink{id: id}, %{id: user_id}) do
    now = DateTime.utc_now() |> DateTime.truncate(:microsecond)

    query =
      from(p in PromoLink,
        where: p.id == ^id and is_nil(p.redeemed_at),
        update: [set: [redeemed_by_user_id: ^user_id, redeemed_at: ^now]]
      )

    case Repo.update_all(query, []) do
      {1, _} ->
        {:ok, Repo.get!(PromoLink, id)}

      {0, _} ->
        # Lost the race — someone else just claimed it (or it was already
        # claimed). Reload + return :already_redeemed so the caller
        # routes the redeemer appropriately.
        {:already_redeemed, Repo.get!(PromoLink, id)}
    end
  end

  defp generate_token do
    @token_byte_length
    |> :crypto.strong_rand_bytes()
    |> Base.url_encode64(padding: false)
  end
end
