# Generates a plain-English recap of a meeting from its events.
# Called when a meeting transitions to adjourned status.
#
# Usage:
#   MeetingRecapService.new(meeting, adapter: AnthropicAdapter.new(model: "claude-sonnet-4-6")).generate!
#
class MeetingRecapService
  def initialize(meeting, adapter: nil)
    @meeting = meeting
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
  end

  def generate!
    events = @meeting.meeting_events.includes(:person, :meeting_agenda_item, meeting_vote_tallies: :person).chronological.to_a

    if events.empty?
      Rails.logger.info "[MeetingRecap] No events for meeting ##{@meeting.id}, skipping"
      return nil
    end

    events_text = events.map { |e| format_event(e) }.join("\n")

    response = @adapter.chat(
      system: system_prompt,
      messages: [{ role: "user", content: "Here are the events from the meeting:\n\n#{events_text}" }],
      max_tokens: 1024
    )

    recap = response[:content]&.strip
    @meeting.update!(recap: recap)
    recap
  end

  private

  def format_event(event)
    parts = []
    parts << "[#{event.occurred_at&.strftime('%-l:%M %p')}]" if event.occurred_at
    parts << "[#{event.entry_type}]"
    parts << "#{event.person.name}:" if event.person
    parts << event.body

    if event.motion? && event.motion_result
      tallies = event.meeting_vote_tallies.map { |t| "#{t.person.name}: #{t.vote}" }
      parts << "(Result: #{event.motion_result}#{tallies.any? ? " — #{tallies.join(', ')}" : ''})"
    end

    parts.join(" ")
  end

  def system_prompt
    <<~PROMPT
      You are a civic journalist writing a meeting recap for an engaged but non-expert audience.

      Given a chronological feed of meeting events (speeches, motions, votes, public comments),
      write a 2-3 paragraph plain-English summary of what happened.

      Focus on:
      - Key decisions made (motions passed/failed and their real-world impact)
      - Notable debate or public comment themes
      - What changed as a result of this meeting

      Write in a clear, direct journalistic style. No bullet points — flowing paragraphs.
      Avoid government jargon. Name specific people when relevant.
      Do NOT start with "The meeting..." — vary your opening.
    PROMPT
  end
end
