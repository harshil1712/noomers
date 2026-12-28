import ReactDOM from "react-dom/client";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { LinkProvider, Toasty } from "@cloudflare/kumo";
import { appToastManager } from "./lib/toast";
import { RouterAnchor } from "./lib/router-link";
import { routeTree } from "./routeTree.gen";
import "./index.css";

// The theme is applied before first paint by /assets/theme.js, a static
// script loaded in index.html (mirrors @noomers/brand/theme behavior).

const router = createRouter({ routeTree });
// Fetch the page's code while the route guard checks the session, not after it.
for (const route of router.getMatchedRoutes(router.latestLocation.pathname)[0])
  void router.loadRouteChunk(route);

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

function Root() {
  return (
    <Toasty toastManager={appToastManager}>
      {/* Kumo Link / LinkButton / Sidebar hrefs navigate through the router. */}
      <LinkProvider component={RouterAnchor}>
        <RouterProvider router={router} />
      </LinkProvider>
    </Toasty>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Root />);
