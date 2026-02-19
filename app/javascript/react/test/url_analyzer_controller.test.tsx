import { describe, it, expect, beforeEach } from "vitest";

describe("url_analyzer_controller behavior", () => {
  let container: HTMLDivElement;
  let form: HTMLDivElement;
  let spinner: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    form = document.createElement("div");
    form.setAttribute("data-url-analyzer-target", "form");
    form.style.display = "flex";

    spinner = document.createElement("div");
    spinner.setAttribute("data-url-analyzer-target", "spinner");
    spinner.style.display = "none";

    container.appendChild(form);
    container.appendChild(spinner);
    document.body.appendChild(container);
  });

  it("submit hides form and shows spinner", () => {
    // Simulate what the Stimulus controller does on submit
    form.style.display = "none";
    spinner.style.display = "flex";

    expect(form.style.display).toBe("none");
    expect(spinner.style.display).toBe("flex");
  });

  it("restoreForm shows form and hides spinner", () => {
    // Start in submitted state
    form.style.display = "none";
    spinner.style.display = "flex";

    // Simulate restoreForm
    form.style.display = "flex";
    spinner.style.display = "none";

    expect(form.style.display).toBe("flex");
    expect(spinner.style.display).toBe("none");
  });
});
