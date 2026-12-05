import { Activity, Bug, FileSliders, Gamepad2, History, Monitor, PanelLeft, Settings, Trophy } from "lucide-react";
import { IconButton } from "../ui/IconButton";
import { SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuItem, sidebarMenuButtonVariants } from "../ui/Sidebar";

const pages = [
  ["session", "Dashboard", Monitor],
  ["profile", "Brawlers", FileSliders],
  ["playstyles", "Playstyles", Gamepad2],
  ["push", "Push all to", Trophy],
  ["history", "History", History],
  ["logs", "Logs", Activity],
  ["debug", "Debug", Bug],
];

export function AppSidebar({ page, navigate, toggle, showDancer }) {
  function link(key, label, Icon) {
    const active = page === key || (key === "settings" && page === "calibration");
    return (
      <button
        className={sidebarMenuButtonVariants()}
        data-slot="sidebar-menu-button"
        data-active={active}
        aria-current={active ? (page === key ? "page" : "location") : undefined}
        onClick={() => navigate(key)}
      >
        <Icon aria-hidden="true" />
        <span>{label}</span>
      </button>
    );
  }
  return (
    <aside id="app-sidebar" data-app-sidebar>
      <SidebarHeader>
        <div className="brandbar">
          <IconButton icon={PanelLeft} label="Hide sidebar" {...toggle} />
          <img src="brand.png" alt="" width="23" height="23" />
          <b>Alyp</b>
        </div>
      </SidebarHeader>
      <SidebarGroup aria-label="Workspace">
        <SidebarMenu>
          {pages.map(([key, label, Icon]) => (
            <SidebarMenuItem key={key}>{link(key, label, Icon)}</SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroup>
      <div className="sidebar-art" aria-hidden="true">
        {showDancer && <img src="shigure-ui-dance.gif" alt="" width="200" height="155" draggable={false} />}
      </div>
      <div className="sidebar-settings">{link("settings", "Settings", Settings)}</div>
    </aside>
  );
}
