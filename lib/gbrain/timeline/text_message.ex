defmodule GBrain.Timeline.TextMessage do
  @moduledoc """
  Body for `event_type: :text_message` — the chat-grade message body
  (user-typed or agent-emitted). While the agent is streaming a reply,
  `streaming` is true and `content` is appended to as chunks arrive;
  on `:turn_done` it flips to false and the content is final.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "timeline_text_messages" do
    field :content, :string
    field :streaming, :boolean, default: false

    timestamps(type: :utc_datetime_usec)
  end

  def changeset(body \\ %__MODULE__{}, attrs) do
    body
    |> cast(attrs, [:content, :streaming])
    |> validate_required([:content])
    |> validate_length(:content, min: 1, max: 64_000)
  end
end
