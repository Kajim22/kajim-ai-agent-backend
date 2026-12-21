// Final Express safety net. Preloaded route modules may run both before and
// after this repair (Render start-command overrides can change -r ordering).
// Capture routes at listen time so late OAuth routes are not silently omitted.
const express = require('express');
const requestPrototype = require('express/lib/request');
const responsePrototype = require('express/lib/response');

const proto = express.application;
const initialRouter = proto && proto._router;
const initialRoutes = initialRouter && Array.isArray(initialRouter.stack)
  ? initialRouter.stack.filter(layer => layer && layer.route)
  : [];

if (initialRouter) delete proto._router;

if (!proto.__akexaFinalExpressRepair) {
  const originalLazyRouter = proto.lazyrouter;
  const originalListen = proto.listen;

  proto.lazyrouter = function repairedLazyRouter(...args) {
    if (!this.request || typeof this.request !== 'object') {
      this.request = Object.create(requestPrototype);
    }
    if (!this.response || typeof this.response !== 'object') {
      this.response = Object.create(responsePrototype);
    }
    return originalLazyRouter.apply(this, args);
  };

  proto.listen = function repairedListen(...args) {
    // Include routes registered on express.application after this module loaded.
    const lateRouter = proto._router;
    const lateRoutes = lateRouter && Array.isArray(lateRouter.stack)
      ? lateRouter.stack.filter(layer => layer && layer.route)
      : [];
    this.lazyrouter();
    for (const layer of [...initialRoutes, ...lateRoutes]) {
      if (!this._router.stack.includes(layer)) this._router.stack.push(layer);
    }
    return originalListen.apply(this, args);
  };

  proto.__akexaFinalExpressRepair = true;
}

console.log(`✓ Final Express init repair ready (${initialRoutes.length} initial routes; late routes captured at listen)`);
