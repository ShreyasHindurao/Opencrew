/* OpenCrew service worker: Web Push display and notification clicks. Payloads are minimal and contain no message text. */
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title : "OpenCrew";
  const kind = typeof data.kind === "string" ? data.kind : "";
  const options = {
    body: kind ? `Needs you: ${kind.replace(/_/g, " ")}` : "Open OpenCrew to see what needs you.",
    tag: typeof data.id === "string" ? data.id : undefined,
    data: { deepLink: data.deepLink && typeof data.deepLink === "object" ? data.deepLink : {} },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = (event.notification.data && event.notification.data.deepLink) || {};
  const params = new URLSearchParams();
  params.set("view", typeof link.view === "string" && link.view ? link.view : "inbox");
  if (link.threadId) params.set("thread", String(link.threadId));
  if (link.botId) params.set("bot", String(link.botId));
  if (link.tab) params.set("tab", String(link.tab));
  const target = `/?${params.toString()}`;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ("focus" in client) {
          if ("navigate" in client) {
            return client.navigate(target).then(() => client.focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
