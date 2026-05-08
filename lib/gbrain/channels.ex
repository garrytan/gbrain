defmodule GBrain.Channels do
  @moduledoc """
  The catalogue of channels a harness can be connected to, and helpers for
  reading/writing the `connected_channels` map stored on a tenant.

  A channel is a *source of life data* for the brain — Gmail, Calendar,
  Slack, a folder of files. Abilities declare which channels they need;
  this module is the single source of truth for what channels exist and
  how their connection state is represented.

  The user never sees the id (`:gmail`) — only the `title` and `tagline`.
  """

  @type id :: :gmail | :calendar | :slack | :files | :claude_desktop

  @type t :: %{
          id: id(),
          title: String.t(),
          tagline: String.t(),
          ornament: String.t(),
          provider: :google | :slack | :anthropic | :local,
          scope_summary: String.t(),
          privacy_note: String.t()
        }

  # The `scope_summary` is shown on the connect screen as the one-line
  # truth about what access we're asking for. The `privacy_note` is the
  # plain-English consequence of granting it, grounded in the fact that
  # data lives on this tenant's own Fly Machine — not in a shared DB.
  @channels [
    %{
      id: :gmail,
      title: "Gmail",
      tagline: "So your harness can read what you read.",
      ornament: "✉",
      provider: :google,
      scope_summary: "Read-only access to your inbox (Google scope: gmail.readonly).",
      privacy_note: """
      Your mail streams into your harness's own machine — not a shared
      database. We can't send, delete, or modify anything. Disconnect
      any time and access is revoked on both our side and Google's.
      """
    },
    %{
      id: :calendar,
      title: "Google Calendar",
      tagline: "So your harness knows what you're walking into.",
      ornament: "◷",
      provider: :google,
      scope_summary: "Read-only access to your calendar (Google scope: calendar.readonly).",
      privacy_note: """
      Your harness reads the events on your calendar so it can tell you
      who you're about to meet with. It can't create or change events.
      Events live on your machine's volume, not in a shared database.
      """
    },
    %{
      id: :slack,
      title: "Slack",
      tagline: "So the things your team says to you don't get lost.",
      ornament: "#",
      provider: :slack,
      scope_summary: "Read-only access to channels you add the app to.",
      privacy_note: """
      Your harness only sees channels where you've explicitly added the
      app — private DMs and other channels are invisible to it.
      Messages are summarized onto your machine's volume; we don't
      copy them into a shared database.
      """
    },
    %{
      id: :files,
      title: "Your notes & files",
      tagline: "Drop in markdown, PDFs, Docs — whatever you've been keeping.",
      ornament: "❦",
      provider: :local,
      scope_summary: "Only the folders you choose to sync — nothing more.",
      privacy_note: """
      Files you sync live on your harness's own volume. Nothing is
      uploaded to a shared database, and we don't index your files for
      anyone else — they're only visible to your harness.
      """
    },
    %{
      id: :claude_desktop,
      title: "Claude Desktop",
      tagline: "Talk to your harness.from inside Claude, on your laptop.",
      ornament: "◈",
      provider: :anthropic,
      scope_summary: "Claude Desktop connects to your harness's MCP endpoint.",
      privacy_note: """
      Claude Desktop talks to your harness's MCP endpoint over a URL
      unique to you. It never sees your OAuth tokens — those stay on
      your machine.
      """
    }
  ]

  @doc "All channels, in display order."
  @spec all() :: [t()]
  def all, do: @channels

  @doc "Fetch a channel by id."
  @spec get(atom() | String.t()) :: t() | nil
  def get(id) when is_binary(id) do
    case safe_to_atom(id) do
      nil -> nil
      atom -> get(atom)
    end
  end

  def get(id) when is_atom(id),
    do: Enum.find(@channels, &(&1.id == id))

  @doc "Is `channel` marked as connected in the `connected` map?"
  @spec connected?(map(), id() | String.t()) :: boolean()
  def connected?(connected, channel_id) when is_map(connected) do
    key = to_string(channel_id)

    case Map.get(connected, key) do
      %{"connected" => true} -> true
      true -> true
      _ -> false
    end
  end

  @doc "Return `{connected_channels, other_channels}` given a connection map."
  @spec split_by_connection(map()) :: {[t()], [t()]}
  def split_by_connection(connected) do
    Enum.split_with(@channels, &connected?(connected, &1.id))
  end

  defp safe_to_atom(str) do
    String.to_existing_atom(str)
  rescue
    ArgumentError -> nil
  end
end
