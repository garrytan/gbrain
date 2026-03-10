class Admin::DeliverabilityController < Admin::BaseController
  def show
    # ── Resend email metrics ──
    @days = parse_days
    since = @days.days.ago.beginning_of_day

    cached = Rails.cache.fetch("admin/email_metrics/#{@days}", expires_in: 5.minutes) do
      stats = EmailEvent.aggregate_stats(since: since)
      {
        stats: stats,
        unique_clicked: EmailEvent.unique_clicked_count(since: since),
        mailer_breakdown: EmailEvent.mailer_breakdown(since: since),
        daily_breakdown: EmailEvent.daily_breakdown(since: since)
      }
    end

    @stats = cached[:stats]
    @sent = @stats["sent"] || 0
    @delivered = @stats["delivered"] || 0
    @bounced = @stats["bounced"] || 0
    @complained = @stats["complained"] || 0
    @clicked = cached[:unique_clicked]

    @delivery_rate = safe_rate(@delivered, @sent)
    @bounce_rate = safe_rate(@bounced, @sent)
    @complaint_rate = safe_rate(@complained, @sent)
    @click_rate = safe_rate(@clicked, @delivered)

    @mailer_breakdown = build_breakdown(cached[:mailer_breakdown])
    @daily_breakdown = build_daily(cached[:daily_breakdown])

    # ── MailReach spam tests ──
    @import_result = Rails.cache.read(ImportSpamTestsJob::CACHE_KEY)
    @spam_tests = SpamTest.recent.limit(20)
    @show_all = params[:all] == "1"
    @spam_tests = SpamTest.recent if @show_all

    @test_in_progress = SpamTest.processing.exists?
  end

  def run_spam_test
    if SpamTest.where(status: %w[pending processing]).exists?
      redirect_to admin_deliverability_path, alert: "A spam test is already in progress."
      return
    end

    email_type = params[:email_type].presence || "digest"
    spam_test = SpamTest.create!(status: "pending", triggered_by: current_user, email_type: email_type)
    CreateSpamTestJob.perform_later(spam_test.id)

    redirect_to admin_deliverability_path, notice: "Spam test started. Results will appear in a few minutes."
  end

  def cancel_spam_test
    spam_test = SpamTest.where(status: %w[pending processing]).order(created_at: :desc).first

    if spam_test
      spam_test.mark_cancelled!
      redirect_to admin_deliverability_path, notice: "Spam test cancelled."
    else
      redirect_to admin_deliverability_path, alert: "No test in progress to cancel."
    end
  end

  def import_spam_tests
    Rails.cache.delete(ImportSpamTestsJob::CACHE_KEY)
    respond_to do |format|
      format.json do
        # Run inline so the fetch response includes the result (import is fast, ~2-3s)
        ImportSpamTestsJob.perform_now
        result = Rails.cache.read(ImportSpamTestsJob::CACHE_KEY) || { status: "failed", imported: 0, skipped: 0, errors: 1, error_messages: ["Job completed but no result written"] }
        render json: result
      end
      format.html do
        ImportSpamTestsJob.perform_later
        redirect_to admin_deliverability_path, notice: "Import started. Results will appear shortly."
      end
    end
  end

  def import_status
    result = Rails.cache.read(ImportSpamTestsJob::CACHE_KEY)
    if result
      render json: result
    else
      render json: { status: "pending" }
    end
  end

  def spam_test_detail
    @spam_test = SpamTest.find(params[:id])

    unless @spam_test.results_json.present?
      redirect_to admin_deliverability_path, alert: "No detailed results available for this test."
      return
    end

    results = @spam_test.results_json
    seeds = results["results"] || []

    @provider_stats = seeds.group_by { |s| s["provider"] }.map do |provider, entries|
      inbox = entries.count { |e| e["received_in"] == "INBOX" }
      spam = entries.count { |e| e["received_in"] == "SPAM" }
      { provider: provider, total: entries.size, inbox: inbox, spam: spam,
        inbox_rate: entries.size > 0 ? (inbox.to_f / entries.size * 100).round(1) : 0 }
    end.sort_by { |s| -s[:total] }

    @seeds = seeds
    @analysis = results["analysis_results"]
    @score = results["final_score"] || results["score"]
    @btob_score = results["btob_score"]
    @btoc_score = results["btoc_score"]
    @sending_provider = results["sending_provider"]
    @reverse_dns = results["sending_reverse_dns_value"]
    @blacklists = results["blacklist_sending_ip"] || []
  end

  def spam_test_preview
    spam_test = SpamTest.find(params[:id])

    unless spam_test.rendered_html.present?
      redirect_to admin_deliverability_path, alert: "No preview available for this test."
      return
    end

    response.set_header("Content-Security-Policy", "script-src 'none'")
    render html: spam_test.rendered_html.html_safe, layout: false
  end

  def spam_test_status
    spam_test = SpamTest.find(params[:id])
    render json: {
      id: spam_test.id,
      status: spam_test.status,
      mailreach_test_id: spam_test.mailreach_test_id,
      inbox_rate: spam_test.inbox_rate,
      spam_rate: spam_test.spam_rate,
      missing_rate: spam_test.missing_rate,
      error_message: spam_test.error_message,
      seeds_total: spam_test.seeds_total,
      seeds_sent: spam_test.seeds_sent,
      seeds_failed: spam_test.seeds_failed
    }
  end

  private

  def build_breakdown(raw)
    result = Hash.new { |h, k| h[k] = Hash.new(0) }
    raw.each do |(key, event_type), count|
      result[key][event_type.to_sym] = count
    end
    result.transform_values do |counts|
      sent = counts[:sent]
      delivered = counts[:delivered]
      counts.merge(
        delivery_rate: safe_rate(delivered, sent),
        bounce_rate: safe_rate(counts[:bounced], sent),
        complaint_rate: safe_rate(counts[:complained], sent),
        click_rate: [safe_rate(counts[:clicked], delivered), 100.0].min
      )
    end.sort_by { |_k, v| -(v[:sent] || 0) }.to_h
  end

  def build_daily(raw)
    by_date = Hash.new { |h, k| h[k] = Hash.new(0) }
    raw.each do |(date, event_type), count|
      by_date[date.to_s][event_type.to_sym] = count
    end
    by_date.sort_by { |date, _| date }.reverse.map do |date, counts|
      { date: date }.merge(counts)
    end
  end
end
