import { describe, expect, it } from "vitest"
import manifest from "../src/manifest.js"
import { pluginManifestV1Schema } from "@paperclipai/shared"

describe("plugin manifest", () => {
  it("passes the installed-release manifest schema and pins its minimum host", () => {
    expect(pluginManifestV1Schema.safeParse(manifest).success).toBe(true)
    expect(manifest.minimumHostVersion).toBe("2026.1117.0")
  })
  it("declares exactly the capabilities the plugin uses", () => {
    expect([...manifest.capabilities].sort()).toEqual([
      "ai.connections.route",
      "events.subscribe",
      "issues.read",
      "plugin.state.read",
      "plugin.state.write",
      "ui.page.register",
      "ui.sidebar.register",
    ])
  })

  it("declares the connection router descriptor", () => {
    expect(manifest.aiConnectionRouter?.name).toBe("Smart Router pool")
    expect(manifest.aiConnectionRouter?.description.length).toBeGreaterThan(0)
  })

  it("registers the decisions page", () => {
    expect(manifest.ui?.slots).toContainEqual({
      type: "page",
      id: "router-decisions",
      displayName: "Smart Router",
      exportName: "RouterDecisionsPage",
      routePath: "router",
    })
  })

  it("adds a sidebar entry so the page is reachable", () => {
    const sidebar = manifest.ui?.slots?.find((slot) => slot.type === "sidebar")
    expect(sidebar).toBeDefined()
    expect(sidebar!.exportName).toBe("RouterSidebarEntry")
  })

  it("builds for Paperclip 1 and Node 24", () => {
    expect(manifest.apiVersion).toBe(1)
    expect(manifest.entrypoints.worker).toBe("./dist/worker.js")
    expect(manifest.entrypoints.ui).toBe("./dist/ui")
  })
})
