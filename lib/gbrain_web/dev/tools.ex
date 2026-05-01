defmodule GBrainWeb.Dev.Tools do
  @moduledoc """
  Catalog of dev-only tools surfaced in the cmd+K palette
  (`GBrainWeb.DevCmdKLive`).

  ## Why a namespace, not just inline LV state

  Each tool is a plain Elixir entry — metadata + a `run` thunk —
  living in one module. Three audiences read this catalog:

    1. **Humans**, via cmd+K.
    2. **AI agents**, eventually via an openclaw skill or similar
       (the catalog is a list of structured affordances; an agent
       can render it the same way the palette does).
    3. **Developers at the IEx prompt**, who can call any tool
       directly: `GBrainWeb.Dev.Tools.run(:sign_out)`, etc.

  Adding a tool = adding one entry to `list/0` (or `users/0` for the
  user-picker sub-list). No new HTTP endpoints, no LV plumbing.

  ## Tool shape

  A tool is `%Tool{key, label, hint, run}`. `run` is a 0-arity
  function returning one of:

    * `{:navigate, url}` — full-page navigation.
    * `{:post, url, params}` — submit a CSRF-tagged form
      (used for sign-in / sign-out, anything that mutates session
      state from the browser).
    * `{:sub, [%Tool{}]}` — open a nested picker (the top-level
      `run` returns dynamic items, e.g. fresh user list).
    * `{:flash, kind, msg}` — show a flash on the destination
      page after navigation.
  """

  alias GBrain.Accounts

  defmodule Tool do
    @moduledoc false
    @enforce_keys [:key, :label, :run]
    defstruct [:key, :label, :hint, :run]

    @type result ::
            {:navigate, String.t()}
            | {:post, String.t(), map()}
            | {:sub, [t()]}
            | {:flash, :info | :error, String.t()}

    @type t :: %__MODULE__{
            key: atom() | {atom(), term()},
            label: String.t(),
            hint: String.t() | nil,
            run: (-> result())
          }
  end

  @doc """
  Top-level tools shown when the palette opens.
  """
  @spec list() :: [Tool.t()]
  def list do
    [
      %Tool{
        key: :open_dev_console,
        label: "Open dev console",
        hint: "/dev",
        run: fn -> {:navigate, "/dev"} end
      },
      %Tool{
        key: :open_live_dashboard,
        label: "Open LiveDashboard",
        hint: "/dev/dashboard",
        run: fn -> {:navigate, "/dev/dashboard"} end
      },
      %Tool{
        key: :toggle_dev_toolbar,
        label: "Toggle dev toolbar",
        hint: "show/hide the bar",
        run: fn -> {:post, "/dev/toolbar/toggle", %{}} end
      },
      %Tool{
        key: :switch_user,
        label: "Switch user…",
        hint: "sign in as",
        run: fn -> {:sub, users()} end
      },
      %Tool{
        key: :switch_role,
        label: "Switch role…",
        hint: "admin / member",
        run: fn -> {:sub, roles()} end
      },
      %Tool{
        key: :sign_out,
        label: "Sign out",
        hint: "/session",
        run: fn -> {:post, "/session", %{"_method" => "delete"}} end
      }
    ]
  end

  @doc """
  Sub-tools for the user-picker. One per existing user — selecting
  signs in as that user via the existing `/dev/login` controller.
  """
  @spec users() :: [Tool.t()]
  def users do
    Accounts.list_users()
    |> Enum.map(fn u ->
      %Tool{
        key: {:sign_in_as, u.id},
        label: "Sign in as #{u.email}",
        hint: u.name || "user",
        run: fn -> {:post, "/dev/login", %{"email" => u.email}} end
      }
    end)
  end

  @doc """
  Sub-tools for the role-picker. POSTs to `/dev/set-role`, which
  resolves the current user + org from the conn (the browser
  pipeline's `FetchCurrentUser` + `CurrentOrg` plugs) and flips the
  membership row. No org context plumbed through the palette — the
  controller flashes an error if there's no org to act on.
  """
  @spec roles() :: [Tool.t()]
  def roles do
    [
      %Tool{
        key: {:set_role, :admin},
        label: "Make me admin",
        hint: "/dev/set-role",
        run: fn -> {:post, "/dev/set-role", %{"role" => "admin"}} end
      },
      %Tool{
        key: {:set_role, :member},
        label: "Make me member",
        hint: "/dev/set-role",
        run: fn -> {:post, "/dev/set-role", %{"role" => "member"}} end
      }
    ]
  end

  @doc """
  Filter a list of tools against a query (case-insensitive substring
  on `label` + `hint`). Used by the LiveView's `phx-keyup` handler.
  """
  @spec filter([Tool.t()], String.t()) :: [Tool.t()]
  def filter(tools, query) when is_binary(query) do
    q = query |> String.trim() |> String.downcase()

    if q == "" do
      tools
    else
      Enum.filter(tools, fn %Tool{label: l, hint: h} ->
        String.contains?(String.downcase(l), q) or
          String.contains?(String.downcase(h || ""), q)
      end)
    end
  end

  @doc """
  Run a tool by key against the top-level catalog. Convenience for
  IEx callers and (eventually) AI bridges that don't want to rebuild
  the lookup themselves.
  """
  @spec run(atom()) :: Tool.result() | {:error, :not_found}
  def run(key) when is_atom(key) do
    case Enum.find(list(), &(&1.key == key)) do
      %Tool{run: r} -> r.()
      nil -> {:error, :not_found}
    end
  end
end
