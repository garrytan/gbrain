defmodule GBrain.Inference.Keys do
  @moduledoc """
  Thin dispatcher across per-provider key catalog modules.

  Real implementations live in:

    * `GBrain.Inference.Anthropic.Keys`
    * `GBrain.Inference.OpenAI.Keys`

  Callers that already know the provider statically should call those
  directly. This module exists for code paths that route across
  providers (the wizard form, the proxy plug) and want to stay
  provider-agnostic.

  Custodian model: see `GBrain.Inference.Anthropic.Key` for the
  full story. Briefly: every key row carries `custodian_org_id`.
  NULL = platform (bytes in env); set = customer (bytes Cloak-encrypted
  in the row).
  """

  alias GBrain.Inference.Anthropic.Keys, as: Anthropic
  alias GBrain.Inference.OpenAI.Keys, as: OpenAI
  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness

  @type provider :: :anthropic | :openai | String.t()

  @providers ~w(anthropic openai)

  @doc """
  Set a customer key for the user's org on the given provider.
  Dispatches to the per-provider module's `set_customer_key/3`.
  """
  @spec set_customer_key(User.t(), provider(), String.t(), keyword()) ::
          {:ok, any()}
          | {:error,
             :invalid_key
             | :empty_key
             | :no_org
             | {:unknown_provider, String.t()}
             | term()}
  def set_customer_key(user, provider, raw_key, opts \\ [])

  def set_customer_key(user, provider, raw_key, opts) when is_atom(provider),
    do: set_customer_key(user, Atom.to_string(provider), raw_key, opts)

  def set_customer_key(%User{} = user, "anthropic", raw_key, opts),
    do: Anthropic.set_customer_key(user, raw_key, adapt_validator(opts, "anthropic"))

  def set_customer_key(%User{} = user, "openai", raw_key, opts),
    do: OpenAI.set_customer_key(user, raw_key, adapt_validator(opts, "openai"))

  def set_customer_key(_user, provider, _raw_key, _opts) when is_binary(provider),
    do: {:error, {:unknown_provider, provider}}

  defp adapt_validator(opts, provider) do
    case Keyword.fetch(opts, :validator) do
      :error ->
        opts

      {:ok, validator} when is_function(validator, 2) ->
        Keyword.put(opts, :validator, fn raw_key -> validator.(provider, raw_key) end)

      {:ok, _other} ->
        opts
    end
  end

  @doc """
  Insert the right inference attachments for a newly-entitled harness.
  Called from `Harnesses.record_entitlement/3` once the plan is known.
  Idempotent — if an attachment already exists for (harness, provider),
  this is a no-op.

  See docs/plans/explicit-inference-attachments.md.
  """
  @spec attach_for_plan(Harness.t(), map() | nil) :: :ok
  def attach_for_plan(%Harness{} = harness, plan) do
    :ok = Anthropic.attach_for_plan(harness, plan)
    :ok = OpenAI.attach_for_plan(harness, plan)
    :ok
  end

  @doc """
  Resolve the CUSTOMER key for a harness + provider, or `nil`. Callers
  that need to know whether a customer key is attached (vs. platform)
  use this; callers that need to know whether the harness is attached
  AT ALL use `resolve_attachment/2`.
  """
  @spec resolve_for_harness(integer(), provider()) :: any() | nil
  def resolve_for_harness(harness_id, provider) when is_atom(provider),
    do: resolve_for_harness(harness_id, Atom.to_string(provider))

  def resolve_for_harness(harness_id, "anthropic"),
    do: Anthropic.resolve_for_harness(harness_id)

  def resolve_for_harness(harness_id, "openai"),
    do: OpenAI.resolve_for_harness(harness_id)

  def resolve_for_harness(_harness_id, _provider), do: nil

  @doc """
  Resolve the full attachment row with the key preloaded, or `nil`.
  Used by the proxy as the authorization handle: a row means
  authorized; nil means refuse with 402.

      case Inference.Keys.resolve_attachment(harness_id, "anthropic") do
        nil -> :refuse
        %{anthropic_key: key} ->
          case Anthropic.Key.type(key) do
            :platform -> use_env_key()
            :customer -> use_decrypted(key)
          end
      end
  """
  @spec resolve_attachment(integer(), provider()) :: struct() | nil
  def resolve_attachment(harness_id, provider) when is_atom(provider),
    do: resolve_attachment(harness_id, Atom.to_string(provider))

  def resolve_attachment(harness_id, "anthropic"),
    do: Anthropic.resolve_attachment(harness_id)

  def resolve_attachment(harness_id, "openai"),
    do: OpenAI.resolve_attachment(harness_id)

  def resolve_attachment(_harness_id, _provider), do: nil

  @doc "Whether the harness has a customer key attached for the provider."
  @spec attached?(integer(), provider()) :: boolean()
  def attached?(harness_id, provider),
    do: not is_nil(resolve_for_harness(harness_id, provider))

  @doc """
  List the user's active customer keys across every provider, newest
  first. Platform rows are filtered out.
  """
  @spec list_active_for_user(User.t()) :: [any()]
  def list_active_for_user(%User{} = user) do
    anthropic = Anthropic.list_active_for_user(user) |> Enum.map(&{:anthropic, &1})
    openai = OpenAI.list_active_for_user(user) |> Enum.map(&{:openai, &1})

    (anthropic ++ openai)
    |> Enum.sort_by(fn {_provider, key} -> key.inserted_at end, {:desc, DateTime})
  end

  @doc """
  Total active customer-key count across all providers and orgs.
  Platform rows are excluded. Used by the admin ticker.
  """
  @spec count_active_customer() :: non_neg_integer()
  def count_active_customer do
    Anthropic.count_active() + OpenAI.count_active()
  end

  @doc "Known providers we support."
  @spec providers() :: [String.t()]
  def providers, do: @providers

  @max_error_msg_chars 300

  @doc """
  Stamp a customer key with the last 4xx the provider returned. Called
  from the inference proxy on any upstream 400/401/402/403 response.
  Truncates the message to a workspace-friendly length.

  Polymorphic across the per-provider Key structs since both have the
  same column names — passes the changeset through Repo.update directly.
  Platform rows are not stamped (caller filters).
  """
  @spec stamp_upstream_error(struct(), String.t() | nil) :: :ok
  def stamp_upstream_error(key, msg) when is_struct(key) do
    truncated =
      (msg || "")
      |> to_string()
      |> String.slice(0, @max_error_msg_chars)

    key
    |> Ecto.Changeset.change(
      last_upstream_error_at: DateTime.utc_now(),
      last_upstream_error_msg: truncated
    )
    |> GBrain.Repo.update()

    :ok
  rescue
    _ -> :ok
  end

  @doc """
  Clear the upstream-error stamp on a key. Called on the next 2xx from
  the provider so the workspace UI doesn't show a stale "your key is
  broken" banner. Idempotent.
  """
  @spec clear_upstream_error(struct()) :: :ok
  def clear_upstream_error(%{last_upstream_error_at: nil}), do: :ok

  def clear_upstream_error(key) when is_struct(key) do
    key
    |> Ecto.Changeset.change(last_upstream_error_at: nil, last_upstream_error_msg: nil)
    |> GBrain.Repo.update()

    :ok
  rescue
    _ -> :ok
  end
end
