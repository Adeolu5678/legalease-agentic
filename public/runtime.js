(function () {
  const STORAGE_KEY = "legalease_byok_key";

  window.LegalEaseAgentRuntime = {
    version: "0.3.0",
    manifestUrl: "/agent-manifest.json",
    actionsModuleUrl: "/site-actions.js",
    bridgeUrl: "/bridge/action-bridge.html",
    _engine: null,
    _actions: null,
    attachEngine: function (engine, actions) {
      this._engine = engine || null;
      this._actions = Array.isArray(actions) ? actions : null;
      if (this._actions) {
        window.__LEGALEASE_SITE_ACTIONS__ = this._actions;
      }
      return true;
    },
    setApiKey: function (key) {
      if (typeof key === "string" && key.trim()) {
        localStorage.setItem(STORAGE_KEY, key.trim());
        if (this._engine && typeof this._engine.updateInferenceConfig === "function") {
          this._engine.updateInferenceConfig({ byokKey: key.trim() });
        }
        return true;
      }
      return false;
    },
    getApiKey: function () {
      return localStorage.getItem(STORAGE_KEY) || null;
    },
    runTurn: async function (prompt, options) {
      if (this._engine && typeof this._engine.runTurn === "function") {
        return this._engine.runTurn(prompt, options || {});
      }
      throw new Error("LegalEase OpenAgenticEngine is not yet attached to window.LegalEaseAgentRuntime.");
    },
    invoke: async function (actionName, payload, options) {
      const requestId =
        (options && options.requestId) ||
        `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      if (this._engine && this._engine.top && this._engine.actions) {
        return this._engine.actions.invoke(
          { base: this._engine.top.base, network: this._engine.top.networkName },
          actionName,
          payload || {},
          requestId,
          this._engine.onActionConfirm
        );
      }
      if (Array.isArray(this._actions)) {
        const action = this._actions.find((a) => a.name === actionName);
        if (!action) {
          throw new Error("Unknown agent action: " + actionName);
        }
        const controller = new AbortController();
        const result = await action.execute(payload || {}, {
          requestId,
          signal: controller.signal
        });
        return {
          ok: true,
          action: actionName,
          requestId,
          status: "succeeded",
          result
        };
      }
      const mod = await import("/site-actions.js");
      const actions = typeof mod.getSiteActions === "function" ? mod.getSiteActions() : [];
      const action = actions.find((a) => a.name === actionName);
      if (!action) {
        throw new Error("Unknown agent action: " + actionName);
      }
      const controller = new AbortController();
      const result = await action.execute(payload || {}, {
        requestId,
        signal: controller.signal
      });
      return {
        ok: true,
        action: actionName,
        requestId,
        status: "succeeded",
        result
      };
    }
  };
})();
