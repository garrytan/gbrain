import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["chartBtn", "tableBtn", "chart", "table"]

  showChart() {
    this.chartTarget.style.display = "block"
    this.tableTarget.style.display = "none"
    this.chartBtnTarget.className = "btn btn-tab-active"
    this.tableBtnTarget.className = "btn btn-tab"
  }

  showTable() {
    this.tableTarget.style.display = "block"
    this.chartTarget.style.display = "none"
    this.tableBtnTarget.className = "btn btn-tab-active"
    this.chartBtnTarget.className = "btn btn-tab"
  }
}
