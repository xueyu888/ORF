import { Outlet } from "react-router-dom";
import { GlobalModals } from "../components/GlobalModals";
import { DomainDataProvider } from "../state/contexts/DomainDataContext";

export default function LegacyObjectiveRoutes() {
  return (
    <DomainDataProvider>
      <Outlet />
      <GlobalModals />
    </DomainDataProvider>
  );
}
