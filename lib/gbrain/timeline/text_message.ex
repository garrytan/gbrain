defmodule GBrain.Timeline.TextMessage do
  @moduledoc """
  Body for `event_type: :text_message` — the chat-grade message body
  (user-typed or agent-emitted).

  `completed_at` models the monotonic transition "in-flight → done":

    - `nil`     → the agent is streaming, content is being appended
    - set       → the content is final

  A sweeper can find stuck streams via
  `WHERE completed_at IS NULL AND inserted_at < NOW() - <ttl>` (partial
  index `timeline_text_messages_in_flight_idx` covers this).
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "timeline_text_messages" do
    field :content, :string
    field :completed_at, :utc_datetime_usec

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(body \\ %__MODULE__{}, attrs) do
    body
    |> cast(attrs, [:content, :completed_at])
    |> validate_required([:content])
    |> validate_length(:content, min: 1, max: 64_000)
  end

  @doc "Convenience: true if the body has reached its final state."
  def completed?(%__MODULE__{completed_at: nil}), do: false
  def completed?(%__MODULE__{}), do: true
end
