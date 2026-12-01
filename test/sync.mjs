export function createSignal() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

export function createGate(expected = 1) {
  let arrivedCount = 0;
  const arrived = createSignal();
  const opened = createSignal();
  return {
    get count() { return arrivedCount; },
    arrived: arrived.promise,
    wait() {
      arrivedCount++;
      if (arrivedCount >= expected) arrived.resolve();
      return opened.promise;
    },
    release() { opened.resolve(); },
  };
}

export function createQueue() {
  const items = [];
  const waiters = [];
  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].check()) {
        const { resolve } = waiters.splice(i, 1)[0];
        resolve();
      }
    }
  };
  return {
    get length() { return items.length; },
    enqueue(value) {
      let release;
      const promise = new Promise(resolve => { release = () => resolve(value); });
      items.push(release);
      notify();
      return promise;
    },
    releaseNext() {
      const next = items.shift();
      if (!next) throw new Error("No pending item to release");
      next();
    },
    waitForLength(n) {
      if (items.length >= n) return Promise.resolve();
      return new Promise(resolve => { waiters.push({ check: () => items.length >= n, resolve }); });
    },
  };
}

export const nextTurn = () => new Promise(resolve => setImmediate(resolve));

export function trackedJSONResponse(body, onConsumed, init) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  let sent = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(bytes);
      } else {
        controller.close();
        onConsumed();
      }
    },
  }, { highWaterMark: 0 }), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}
