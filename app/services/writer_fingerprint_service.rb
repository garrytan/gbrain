# Computes and persists an ideological fingerprint for a Writer based on
# implied_beliefs extracted from their ArticleAnalysis records.
#
# Four axes, each from -1.0 to +1.0:
#   equity_vs_merit:          -1.0 (equity-first) to +1.0 (merit-first)
#   collective_vs_individual: -1.0 (collective) to +1.0 (individual)
#   institutional_vs_personal: -1.0 (institutional trust) to +1.0 (personal agency)
#   structural_vs_agency:     -1.0 (structural barriers) to +1.0 (personal agency)
#
# Requires MIN_ARTICLES analyzed articles to compute a meaningful fingerprint.
# Updates incrementally — each computation merges with existing fingerprint.
#
# Usage:
#   WriterFingerprintService.new(writer).compute!
#   writer.reload.ideological_fingerprint
#   # => {"equity_vs_merit" => -0.6, "collective_vs_individual" => -0.4, ...}
#
class WriterFingerprintService
  MIN_ARTICLES = 3

  AXES = %w[equity_vs_merit collective_vs_individual institutional_vs_personal structural_vs_agency].freeze

  # Keywords that signal each pole of each axis
  AXIS_SIGNALS = {
    "equity_vs_merit" => {
      negative: %w[equity equitable inclusion inclusive systemic disparities gaps access barriers underrepresented],
      positive: %w[merit meritocracy achievement excellence standards rigor competitive talent performance]
    },
    "collective_vs_individual" => {
      negative: %w[community collective solidarity shared mutual public commons social systemic],
      positive: %w[individual personal choice freedom liberty entrepreneurial self-reliance autonomy]
    },
    "institutional_vs_personal" => {
      negative: %w[institution institutional system systemic regulation oversight accountability governance policy],
      positive: %w[personal individual responsibility agency choice empowerment self-determination entrepreneurial]
    },
    "structural_vs_agency" => {
      negative: %w[structural systemic barriers racism discrimination oppression inequality poverty],
      positive: %w[agency effort hard-work bootstrap opportunity choice responsibility grit determination]
    }
  }.freeze

  def initialize(writer)
    @writer = writer
  end

  def compute!
    analyses = @writer.article_analyses.completed
      .where.not(implied_beliefs: nil)
      .pluck(:implied_beliefs)

    if analyses.size < MIN_ARTICLES
      return nil
    end

    all_beliefs = analyses.flatten.compact.map(&:downcase)
    return nil if all_beliefs.empty?

    fingerprint = {}
    AXES.each do |axis|
      fingerprint[axis] = compute_axis(all_beliefs, axis)
    end

    @writer.update!(ideological_fingerprint: fingerprint)
    fingerprint
  end

  def compute
    analyses = @writer.article_analyses.completed
      .where.not(implied_beliefs: nil)
      .pluck(:implied_beliefs)

    return nil if analyses.size < MIN_ARTICLES

    all_beliefs = analyses.flatten.compact.map(&:downcase)
    return nil if all_beliefs.empty?

    fingerprint = {}
    AXES.each do |axis|
      fingerprint[axis] = compute_axis(all_beliefs, axis)
    end

    fingerprint
  end

  private

  def compute_axis(beliefs, axis)
    signals = AXIS_SIGNALS[axis]
    negative_count = 0
    positive_count = 0

    beliefs.each do |belief|
      signals[:negative].each { |kw| negative_count += 1 if belief.include?(kw) }
      signals[:positive].each { |kw| positive_count += 1 if belief.include?(kw) }
    end

    total = negative_count + positive_count
    return 0.0 if total == 0

    # Normalize to [-1.0, 1.0]: negative keywords push toward -1, positive toward +1
    ((positive_count - negative_count).to_f / total).round(2)
  end
end
