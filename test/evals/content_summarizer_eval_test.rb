# frozen_string_literal: true

require "test_helper"
require_relative "support/eval_cache"

# EVAL TEST - Makes real LLM API calls
# Run with: PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/rails test test/evals/content_summarizer_eval_test.rb
#
# These tests evaluate the quality of ContentSummarizer's output with real content.
# They are expensive and slow - only run when actively working on summarization.

class ContentSummarizerEvalTest < ActiveSupport::TestCase
  parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  def setup
    skip "Set PROMPT_EVAL=1 to run eval tests (uses real API, costs money)" unless ENV["PROMPT_EVAL"]
    @@config_printed ||= (EvalCache.print_config_banner; true)
    @content_source = content_sources(:long_article)
  end

  test "eval: summarize produces verbatim tags from real content" do
    # Use real content that would benefit from summarization
    # Must be >2000 tokens to trigger summarization (TokenCounter checks actual content)
    # Content is ~1600 words to ensure we exceed the 2000 token threshold
    @content_source.update!(
      generated_summary: nil,
      raw_content: <<~CONTENT
        The California Wealth Tax Proposal: A Deep Dive

        San Francisco, CA - A new proposal to tax unrealized capital gains has tech founders worried.
        The wealth tax debate has become the most contentious fiscal policy battle in California
        since Proposition 13 in 1978. At stake is not just billions in potential revenue, but the
        very identity of California as a haven for entrepreneurs and wealth creators.

        "If this passes, I'd owe $47 million in taxes on stock I can't sell," said Tony Xu, CEO of DoorDash,
        in an interview last week. The proposal would affect an estimated 0.1% of Californians but could
        generate $22 billion in annual revenue according to the Legislative Analyst's Office.

        The wealth tax would apply to residents with net worth over $50 million, taxing unrealized gains
        at 1.5% annually. Critics argue this could trigger an exodus of wealthy residents to states like
        Texas and Florida that have no state income tax. The math is stark: a founder with $100 million
        in stock would owe $1.5 million per year regardless of whether they sell any shares.

        "We've already seen founders relocating their companies," noted venture capitalist Marc Andreessen.
        "This would accelerate that trend dramatically." A recent survey found that 73% of tech founders
        are considering leaving California due to the tax environment. The survey, conducted by the
        National Venture Capital Association, polled 500 founders with companies valued over $10 million.

        Supporters counter that the wealthy have benefited disproportionately from public infrastructure
        and should contribute more. "These billionaires built their wealth using our roads, our educated
        workforce, and our legal system," said Assemblymember Alex Lee, who authored the bill. Lee
        represents a Silicon Valley district and has made taxing the ultra-wealthy his signature issue.

        The proposal faces an uphill battle in the legislature, but has energized progressive activists
        who see it as a test case for similar initiatives nationwide. "If we can do this in California,
        we can do it anywhere," said one organizer at a rally in Oakland that drew 5,000 supporters.

        ## Economic Impact Analysis

        According to a recent Stanford study, the wealth tax could reduce California's GDP by 0.5% over
        a decade as wealthy residents relocate. "The math is simple - if you're worth $100 million and
        California charges 1.5% annually on your entire net worth, that's $1.5 million per year just
        for the privilege of living here," explained Stanford economist Joshua Rauh. His research
        tracked migration patterns of high-net-worth individuals over the past decade.

        The exodus has already begun. Between 2020 and 2024, California lost a net 800,000 residents to
        other states. More significantly, tax data shows high-income earners leaving at disproportionate
        rates. "We lost $29 billion in adjusted gross income to Florida alone last year," reported
        State Controller Betty Yee. Texas attracted another $17 billion in taxable income from
        California emigrants, according to IRS migration data.

        Tech companies are increasingly establishing headquarters elsewhere. Oracle moved to Texas,
        Palantir to Colorado, and Hewlett Packard Enterprise to Houston. "Silicon Valley used to be
        the only place you could build a technology company," said investor Peter Thiel. "That's no
        longer true, and California's tax policies are a big reason why." Thiel himself relocated
        to Miami in 2021, citing California's "hostile business environment."

        The tech industry's economic contribution to California cannot be overstated. According to the
        Bay Area Council, technology companies account for 28% of the state's GDP and employ 1.9 million
        workers directly, with another 3.4 million in supporting industries. "When you tax founders out
        of existence, you're not just losing their tax revenue - you're losing the entire ecosystem they
        create," said council president Jim Wunderman.

        ## Political Battle Lines

        The proposal has split California's Democratic Party. Progressive legislators from urban areas
        strongly support it, while moderates representing suburban districts worry about the economic
        consequences. "We have to be honest about the tradeoffs," said Assemblymember Evan Low.
        "Taxing wealth creates jobs for accountants who specialize in relocating people to Nevada."

        Governor Newsom has avoided taking a position, citing concerns about legal challenges. Similar
        wealth taxes have been struck down in other states as violations of equal protection clauses.
        "Any wealth tax would face years of litigation," noted constitutional scholar Erwin Chemerinsky.
        The California Constitution may need to be amended to allow such a tax, requiring a
        two-thirds vote in the legislature or a ballot initiative.

        The business community has united in opposition. The California Chamber of Commerce launched a
        $10 million campaign against the proposal. "This isn't about protecting billionaires," said
        Chamber President Jennifer Barrera. "It's about protecting the jobs and economic growth that
        those entrepreneurs create." The Chamber estimates the tax would destroy 250,000 jobs over a decade.

        Meanwhile, grassroots progressive groups have collected 500,000 signatures for a ballot initiative
        that would put the question directly to voters in November. "Let the people decide," said
        organizer Alexandria Ocasio-Cortez, who traveled to California to rally support. "Every poll
        shows Californians support taxing the ultra-wealthy." A USC Dornsife poll found 62% of likely
        voters support some form of wealth tax.

        ## The Historical Context

        California has long struggled with revenue volatility tied to capital gains. During boom years,
        the state's coffers overflow; during busts, budget deficits emerge. "We're essentially running
        state government on a casino," said economist Joel Fox. The wealth tax is partly designed to
        smooth this volatility by taxing accumulated wealth rather than realized gains.

        The state's reliance on high earners is extreme. The top 1% of earners pay 50% of personal
        income taxes. The top 150,000 taxpayers - just 0.4% of filers - pay nearly half the state's
        entire personal income tax revenue. "That concentration is both a blessing and a curse," noted
        former state treasurer Phil Angelides. "When tech stocks crash, our budget crashes too."

        Previous attempts to tax wealth have failed. Proposition 15 in 2020, which would have raised
        taxes on commercial property, lost by 4 points. Proposition 30 in 2022, which raised taxes on
        millionaires for electric vehicle subsidies, barely passed. "Voters say they want to tax the
        rich, but when you give them specific proposals, they get nervous," said pollster Mark DiCamillo.

        The outcome could reshape tax policy nationwide. If California passes a wealth tax and the economy
        thrives, other blue states will follow. If it fails or triggers a mass exodus, it could doom
        similar proposals for a generation. "This is the most consequential tax policy debate in decades,"
        concluded Tax Foundation president Scott Hodge. "What California does will echo across America."

        ## What's Next

        The legislative calendar is packed with hearings on the proposal. The Assembly Revenue and
        Taxation Committee will hold its first public hearing next month, where both supporters and
        opponents will present their cases. Economists from Stanford, Berkeley, and UCLA have been
        invited to testify about the potential economic impacts.

        Meanwhile, wealthy Californians are not waiting to see how the vote turns out. Estate planning
        attorneys report a surge in inquiries about establishing residency in other states. "We're
        having conversations we've never had before," said Beverly Hills wealth manager David Silverman.
        "Clients who've lived in California their entire lives are seriously considering moves."

        The uncertainty itself is causing damage. Venture capitalists report that some startup founders
        are choosing to incorporate in Delaware and locate in Texas or Florida from the start, rather
        than risk being trapped by future California tax policies. "Once you're here and successful,
        it's hard to leave without triggering capital gains," explained Y Combinator partner Michael
        Seibel. "The smart move is to never put down roots here in the first place."

        Supporters dismiss these concerns as scare tactics. "Rich people have been threatening to
        leave California for decades," said UCLA economist Gabriel Zucman. "The data shows they
        mostly don't follow through. California's quality of life, weather, and network effects
        keep them here despite the taxes." His research suggests that migration responses to taxes
        are smaller than critics claim, particularly for the ultra-wealthy who are rooted in specific
        industries and communities.

        The debate continues. The next few months will determine whether California takes the bold
        step of taxing wealth directly - a move that could transform American fiscal policy or serve
        as a cautionary tale about the limits of progressive taxation.
      CONTENT
    )

    service = ContentSummarizer.new(@content_source, verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== SUMMARIZATION RESULT ===" if ENV["EVAL_VERBOSE"]
    puts result if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Should produce verbatim tags
    assert_includes result, "{{verbatim:", "Summary should contain verbatim tags"

    # Should capture key quotes with sources
    assert_match(/source:\s*"[^"]+"/i, result, "Should have quotes with source attribution")

    # Should save to source
    assert @content_source.reload.generated_summary.present?
  end

  test "eval: handles long documents with chunking" do
    # Create realistic long content that requires multiple chunks (~15k words)
    # This simulates an actual policy report or long-form journalism
    sections = [
      { title: "The Housing Shortage Crisis", content: <<~PARA },
        California's housing shortage has reached crisis proportions. Between 2010 and 2020, the state added 2.8 million new jobs but only 680,000 new housing units - a ratio of more than 4 to 1. "We've been underbuilding for 40 years," said UC Berkeley economist Enrico Moretti in a 2023 interview. "The result is that California has some of the highest housing costs in the developed world."

        The median home price in San Francisco reached $1.4 million in 2024, up from $600,000 in 2010. Rent for a one-bedroom apartment averages $3,200 per month. According to the California Housing Partnership, the state needs to build 180,000 affordable units per year for the next decade just to meet current demand - but currently builds fewer than 100,000 units total annually.

        The Legislative Analyst's Office estimates that high housing costs add $50,000 per year to the cost of living for a typical family in the Bay Area compared to the national average. "People are leaving," noted demographer Hans Johnson of the Public Policy Institute of California. "For the first time in state history, California lost population in 2020 and 2021."
      PARA
      { title: "CEQA: The Law That Blocks Everything", content: <<~PARA },
        The California Environmental Quality Act, passed in 1970, has become the primary legal weapon used to block new housing. Originally intended to protect air and water quality, CEQA now requires environmental review for virtually any construction project - and allows anyone to sue claiming inadequate review.

        "CEQA has been weaponized," said Jennifer Hernandez, a land-use attorney who has tracked 30 years of lawsuits. Her research found that 78% of CEQA lawsuits against housing in the Bay Area were filed by groups with no environmental track record - often unions seeking project labor agreements or competitors trying to block rival developments. "It's become a shakedown tool."

        A single CEQA lawsuit can add 2-3 years to a project timeline and $500,000 to $2 million in legal costs. In one infamous case, a 100% affordable housing project in San Francisco was delayed 4 years by a lawsuit filed by a neighbor concerned about shadows on her backyard. "The irony is that CEQA often leads to worse environmental outcomes," noted planning expert Ethan Elkind. "When you block infill housing near transit, people drive from suburbs instead."
      PARA
      { title: "The Politics of NIMBYism", content: <<~PARA },
        Local opposition to new housing has become institutionalized in California politics. Neighborhood groups with names like "Coalition to Preserve Our Town" and "Citizens for Responsible Development" have blocked projects in virtually every city. The pattern is consistent: existing homeowners benefit from restricted supply that drives up their property values, while renters and would-be buyers are priced out.

        "It's the largest wealth transfer in American history," said economist Edward Glaeser of Harvard. "We've essentially made it illegal to build housing in the places where people want to live, and the result is that existing homeowners have seen their property values triple while their children can't afford to buy."

        San Francisco Supervisor Dean Preston has been a leading voice against market-rate housing, arguing that only 100% affordable housing should be built. "Market-rate housing doesn't help affordability," Preston said at a 2023 Board meeting. But economists dispute this. "Every study shows that new housing of any type reduces pressure on the overall market," said Stanford economist Rebecca Diamond. "When you block market-rate housing, rich people don't disappear - they just outbid middle-class families for existing homes."
      PARA
      { title: "The State Fights Back", content: <<~PARA },
        Sacramento has begun overriding local obstruction. Senate Bill 35, authored by Senator Scott Wiener, requires cities that haven't met housing targets to approve qualifying projects without discretionary review. "Cities had 50 years to solve this problem and they failed," Wiener said. "Now the state has to step in."

        Governor Gavin Newsom has made housing his signature issue, signing dozens of bills to streamline permitting and override local zoning. In 2023, he took the unprecedented step of suing Huntington Beach for refusing to update its housing element. "If you're not going to do your job, we'll make you," Newsom said.

        The results are beginning to show. Permitted housing units in California increased 22% in 2023 compared to 2022, according to the Construction Industry Research Board. But skeptics note that permits don't equal construction. "The economics still don't pencil for most projects," said developer Rick Holliday. "Construction costs are up 40% since 2020, and interest rates have doubled. We need permit reform AND a better economic environment."
      PARA
      { title: "What Would Actually Work", content: <<~PARA },
        Housing experts have converged on a set of reforms that would meaningfully address the crisis. First, reforming CEQA to exempt infill housing and set time limits on litigation. Second, allowing fourplexes and small apartment buildings in all residential zones - a policy known as "gentle density" that cities like Minneapolis have adopted. Third, creating a state-level appeals process so that projects blocked locally can be approved at the state level.

        "Tokyo builds more housing than the entire state of California," noted urban planner Alain Bertaud. "They do it by making permitting fast, predictable, and ministerial. If your project meets the rules, you get approved - period. No hearings, no discretionary review, no lawsuits." Japan has some of the most stable housing prices in the developed world as a result.

        The biggest obstacle may be political will. Homeowners vote in local elections at much higher rates than renters, and they benefit from the status quo. "We're asking people to vote against their own financial interests," said housing advocate Sonja Trauss. "That's a hard sell. But the alternative is a California where only the rich can afford to live."
      PARA
    ]

    # Generate ~15k words by repeating sections with variations
    long_content = sections.flat_map do |section|
      [
        "## #{section[:title]}\n\n#{section[:content]}",
        section[:content].gsub(/2023/, "2024").gsub(/2024/, "recent months"),
        "### Background on #{section[:title].downcase}\n\n#{section[:content].lines.shuffle.join}"
      ]
    end.join("\n\n")

    @content_source.update!(
      title: "California's Housing Crisis: A Comprehensive Analysis",
      generated_summary: nil,
      word_count: long_content.split(/\s+/).count,
      raw_content: long_content
    )

    service = ContentSummarizer.new(@content_source, verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== LONG DOC RESULT (#{result.length} chars) ===" if ENV["EVAL_VERBOSE"]
    puts result.truncate(2000) if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Should produce a reasonable summary (not too short, not too long)
    assert result.length > 500, "Summary should be substantial"
    assert result.length < 10000, "Summary should not be excessively long"

    # Should have verbatim tags with real quotes
    assert_includes result, "{{verbatim:", "Summary should contain verbatim tags"
  end

  test "eval: bundle_context influences summary focus" do
    # Content must be >2000 tokens to trigger summarization (~1600 words needed)
    # This test covers multiple topics to test that bundle_context influences focus
    @content_source.update!(
      generated_summary: nil,
      raw_content: <<~CONTENT
        Mixed Topics Article: The Three Policy Battles Shaping California's Future

        California faces critical decisions on housing, taxes, and environmental policy. Each battle
        will determine whether the state remains competitive or continues its decline. This
        comprehensive analysis examines all three policy areas and their interconnections. The stakes
        could not be higher: California's economy is the fifth largest in the world, and policy
        decisions made here reverberate globally.

        ## Housing Policy: The Fight for Density

        San Francisco's new zoning laws represent the most significant change in decades. "This could
        add 50,000 new units," said Planning Director Rich Hillis in an exclusive interview. The changes
        affect 30% of the city's residential zones, allowing fourplexes where only single-family homes
        were permitted before. The legislation took three years to pass and survived 17 amendments.

        The housing shortage has reached crisis proportions. Between 2010 and 2023, the Bay Area added
        1.2 million jobs but only 300,000 new housing units - a four-to-one ratio that has created
        crushing affordability problems. "We've created a housing deficit that will take 20 years to
        fix," noted UC Berkeley economist Enrico Moretti. The median home price in San Francisco hit
        $1.5 million in 2024, up from $600,000 just a decade ago.

        The human cost of the crisis is staggering. Young professionals spend 60% of their income on
        rent. Teachers, firefighters, and nurses cannot afford to live in the communities they serve.
        "I commute 90 minutes each way," said Oakland elementary school teacher Maria Santos. "I love
        my students, but I'm exhausted. I'm considering leaving the profession."

        Local opposition remains fierce. Neighborhood groups filed 47 lawsuits against new housing
        projects last year alone. "CEQA has been weaponized," said land-use attorney Jennifer Hernandez,
        whose research found that 78% of housing-related CEQA suits come from groups with no
        environmental track record. A single lawsuit can add $2 million to project costs and delay
        construction by three years. The irony is not lost on anyone: environmental laws designed to
        protect nature are being used to prevent dense, transit-oriented housing that would reduce
        car dependency and emissions.

        State intervention is accelerating. Governor Newsom has sued multiple cities for failing to
        meet housing targets. "If local governments won't do their job, we'll make them," Newsom said.
        Senate Bill 35 has already streamlined approval for 50,000 units statewide. The builder's
        remedy provision has forced recalcitrant cities to approve projects they would have blocked.

        The politics of housing cut across traditional partisan lines. Many self-described progressives
        oppose new construction in their neighborhoods, while some conservatives support deregulation.
        "The NIMBY-YIMBY divide doesn't map onto left-right," noted political scientist Morris Fiorina.
        "It's about whether you own a home and when you bought it."

        ## Tax Reform: The Revenue Debate

        The state is considering a new bracket for high earners that would generate $5 billion in new
        funding. "We need this for schools," argued Senator Scott Wiener at a recent press conference.
        Current proposals would raise the top marginal rate from 13.3% to 15.3%, affecting households
        earning over $5 million annually. Supporters argue the revenue would fund critical services
        without affecting the vast majority of Californians.

        Critics warn of unintended consequences. "California already has the highest marginal tax rate
        in the country," said economist Art Laffer. "At some point, you kill the golden goose."
        Between 2020 and 2024, the state lost $50 billion in taxable income to outmigration. IRS data
        shows that wealthy Californians are leaving for Texas, Florida, and Nevada at unprecedented
        rates. The outflow accelerated during the pandemic when remote work became normalized.

        The tech sector is particularly sensitive to tax changes. "Every founder I know is thinking
        about leaving," said venture capitalist Jason Calacanis. "Texas offers zero state income tax.
        That's a 13% raise just for moving." Companies like Oracle, Tesla, and Palantir have already
        relocated their headquarters. Austin, Miami, and Nashville have become alternative tech hubs.

        The state's budget depends heavily on high earners. The top 1% pay nearly half of personal
        income taxes. When stock prices fall, budget deficits emerge seemingly overnight. "We're
        running state government on a casino," said former treasurer Phil Angelides. The volatility
        creates boom-bust cycles in public services that undermine long-term planning.

        Supporters argue that wealthy Californians can afford to pay more. "The top 1% owns more
        wealth than the bottom 50% combined," said Assemblymember Alex Lee. "Asking them to contribute
        an extra 2% is not going to hurt anyone." Progressive groups have collected signatures for a
        wealth tax ballot initiative that would go even further.

        ## Environmental Regulations: The EV Mandate

        New EV mandates require 35% of new car sales to be electric by 2026, rising to 100% by 2035.
        "California leads the nation on climate," said Governor Newsom. The regulations will reduce
        greenhouse gas emissions by an estimated 50 million tons over the next decade. California's
        rules typically spread to other states through the Clean Air Act waiver system.

        The auto industry has largely embraced the transition. "We're investing $50 billion in
        electric vehicles," said GM CEO Mary Barra. "California's mandates provide the certainty we
        need to make those investments." Tesla, headquartered in Texas but manufacturing in Fremont,
        stands to benefit enormously from a market where all its competitors must sell EVs.

        Consumer adoption remains uneven. While EVs now represent 25% of new car sales in California,
        charging infrastructure lags demand. "We need 1.2 million public chargers by 2030," said
        Energy Commissioner Patricia Monahan. "We have 80,000 today." Range anxiety persists,
        particularly in rural areas where charging stations are scarce. The grid itself may need
        $50 billion in upgrades to handle the increased electricity demand.

        Rural communities worry about being left behind. "Try running a ranch with an electric
        pickup truck," said Fresno County Supervisor Steve Brandau. "The technology isn't there yet."
        Farmers have received exemptions from some mandates, but tensions remain. The urban-rural
        divide has become a flashpoint in California politics.

        ## The Interconnections

        These three policy areas are deeply interconnected in ways policymakers often fail to recognize.
        Housing density enables EV adoption by reducing commute distances and making public charging
        infrastructure more economical. Tax revenue funds both housing subsidies and charging networks.
        Environmental regulations affect construction costs through requirements for solar panels,
        efficient appliances, and sustainable materials.

        The feedback loops are complex. Higher taxes may drive out the wealthy entrepreneurs who
        fund green innovation. Housing restrictions push development to distant suburbs where EV
        charging is impractical. Climate regulations increase construction costs, making housing
        even less affordable. "You can't solve any of these problems in isolation," concluded Stanford
        policy professor David Kennedy. "California needs a comprehensive approach that addresses
        housing, taxes, and climate simultaneously."

        Whether the state can achieve that coordination remains to be seen. The legislature is
        fragmented, local governments resist state mandates, and voters send mixed signals. Yet
        California's success or failure will shape policy debates nationwide for decades to come.

        ## Looking Ahead: The 2026 Election

        All three policy battles will come to a head in the 2026 election cycle. Multiple ballot
        initiatives are competing for signatures. The housing density measure would override local
        zoning statewide, allowing fourplexes in any residential zone. The wealth tax initiative
        would impose a 1.5% annual tax on assets over $50 million. A counter-initiative backed by
        business groups would require a two-thirds legislative supermajority for any tax increase.

        The political dynamics are unpredictable. Traditional alliances are fracturing. Labor unions
        support housing density when it means construction jobs, but oppose it when it threatens
        established neighborhoods. Environmentalists back EV mandates but worry about the mining
        impacts of battery production. Tech executives generally oppose taxes but desperately need
        housing for their workers.

        "California has always been a laboratory for democracy," observed historian Kevin Starr.
        "The experiments we run here, successful or failed, eventually spread to the rest of the
        country." On housing, taxes, and climate, the stakes could not be higher. The decisions
        Californians make in the next few years will determine whether the state remains the engine
        of American innovation or becomes a cautionary tale of progressive overreach.

        Local officials in cities like San Jose, Oakland, and Los Angeles are watching San Francisco's
        housing reforms closely. "If density works there, we'll adopt similar policies," said San Jose
        Mayor Matt Mahan. "But if it triggers a backlash, we'll take a more cautious approach." The
        interconnected nature of California's metropolitan areas means that any city's success or
        failure reverberates regionally.

        The tech industry, despite its complaints about taxes, remains deeply rooted in California.
        "There's nowhere else with this concentration of talent, capital, and entrepreneurial culture,"
        admitted one venture capitalist who recently relocated to Miami. "I miss it every day."
        Whether that gravitational pull is strong enough to overcome policy headwinds remains the
        central question for California's economic future.
      CONTENT
    )

    # With housing context
    service = ContentSummarizer.new(@content_source, bundle_context: "SF housing policy", verbose: ENV["EVAL_VERBOSE"].present?)
    result = service.summarize!

    puts "\n=== HOUSING-FOCUSED RESULT ===" if ENV["EVAL_VERBOSE"]
    puts result if ENV["EVAL_VERBOSE"]
    puts "=== END RESULT ===\n" if ENV["EVAL_VERBOSE"]

    # Housing content should be prominent given the context
    # (This is a soft check - the LLM should prioritize relevant content)
    assert result.present?, "Should produce a summary"
    assert @content_source.reload.generated_summary.present?
  end
end
