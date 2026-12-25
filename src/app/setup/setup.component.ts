import { Component, HostListener } from "@angular/core";
import { Router } from "@angular/router";
import { NgbModal } from "@ng-bootstrap/ng-bootstrap";
import { ToastrService } from "ngx-toastr";
import { invoke } from "@tauri-apps/api/core";
import { SourceType } from "../models/sourceType";
import { Source } from "../models/source";
import { open } from "@tauri-apps/plugin-dialog";
import { ConfirmModalComponent } from "./confirm-modal/confirm-modal.component";
import { MemoryService } from "../memory.service";
import { ErrorService } from "../error.service";
import { ConfirmDeleteModalComponent } from "../confirm-delete-modal/confirm-delete-modal.component";

@Component({
  selector: "app-setup",
  templateUrl: "./setup.component.html",
  styleUrl: "./setup.component.css",
})
export class SetupComponent {
  constructor(
    private nav: Router,
    private toastr: ToastrService,
    private modalService: NgbModal,
    public memory: MemoryService,
    private error: ErrorService,
    private modal: NgbModal,
  ) { }
  loading = false;
  showPassword = false;
  showAdvanced = false;
  moreMenuOpen = false;
  sourceTypeEnum = SourceType;
  source: Source = {
    source_type: SourceType.Xtream,
    enabled: true,
    use_tvg_id: false,
  };

  get sourceTypeHint(): string {
    switch (this.source.source_type) {
      case SourceType.Xtream:
        return "Sign in with your provider's server URL, username, and password.";
      case SourceType.M3ULink:
        return "Recommended for M3U: auto-refresh channels whenever your provider updates.";
      case SourceType.M3U:
        return "Load a local .m3u or .m3u8 playlist file stored on this device.";
      case SourceType.Custom:
        return "Create an empty source and add your own channels manually.";
      case SourceType.CustomImport:
        return "Restore a Lighthouse export backup file (.otvp).";
      default:
        return "";
    }
  }

  get hasAdvancedValues(): boolean {
    const hasUserAgent =
      (this.source.source_type === SourceType.M3ULink ||
        this.source.source_type === SourceType.Xtream) &&
      !!this.source.user_agent?.trim();
    const hasTvgId =
      (this.source.source_type === SourceType.M3U ||
        this.source.source_type === SourceType.M3ULink) &&
      !!this.source.use_tvg_id;
    return hasUserAgent || hasTvgId;
  }

  get showAdvancedSection(): boolean {
    return (
      this.source.source_type === SourceType.M3U ||
      this.source.source_type === SourceType.M3ULink ||
      this.source.source_type === SourceType.Xtream
    );
  }

  get loadingLabel(): string {
    switch (this.source.source_type) {
      case SourceType.Xtream:
        return "Signing in and syncing catalog…";
      case SourceType.M3ULink:
        return "Fetching playlist from URL…";
      case SourceType.M3U:
        return "Importing playlist file…";
      case SourceType.Custom:
        return "Creating custom source…";
      case SourceType.CustomImport:
        return "Importing backup file…";
      default:
        return "Connecting to source…";
    }
  }

  togglePassword() {
    this.showPassword = !this.showPassword;
  }

  toggleAdvanced() {
    this.showAdvanced = !this.showAdvanced;
  }

  get isSecondarySourceType(): boolean {
    return (
      this.source.source_type === SourceType.M3U ||
      this.source.source_type === SourceType.Custom ||
      this.source.source_type === SourceType.CustomImport
    );
  }

  get moreTabLabel(): string {
    switch (this.source.source_type) {
      case SourceType.M3U:
        return "M3U File";
      case SourceType.Custom:
        return "Custom";
      case SourceType.CustomImport:
        return "Import";
      default:
        return "More";
    }
  }

  toggleMoreMenu(event: Event) {
    event.stopPropagation();
    this.moreMenuOpen = !this.moreMenuOpen;
  }

  @HostListener("document:click")
  onDocumentClick() {
    if (this.moreMenuOpen) {
      this.moreMenuOpen = false;
    }
  }

  @HostListener("document:keydown", ["$event"])
  onKeyDown(event: KeyboardEvent) {
    if (event.key == "Escape" && this.moreMenuOpen) {
      this.moreMenuOpen = false;
      event.preventDefault();
      return;
    }
    if (
      (event.key == "Escape" || event.key == "Backspace") &&
      this.memory.AddingAdditionalSource &&
      !this.isInputFocused()
    ) {
      this.goBack();
      event.preventDefault();
    }
  }

  isInputFocused(): boolean {
    const activeElement = document.activeElement;
    return (
      activeElement instanceof HTMLInputElement ||
      activeElement instanceof HTMLTextAreaElement ||
      activeElement instanceof HTMLSelectElement
    );
  }

  ngOnInit(): void { }

  switchMode(sourceType: SourceType) {
    this.source.source_type = sourceType;
    this.showPassword = false;
    this.moreMenuOpen = false;
  }

  goBack() {
    this.nav.navigateByUrl("settings");
  }

  async getM3U() {
    this.removeUnusedFieldsFromSource();
    const file = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "extension", extensions: ["m3u", "m3u8"] }],
    });
    if (file == null) {
      return;
    }
    this.loading = true;
    this.source.url = file;
    try {
      await invoke("get_m3u8", { source: this.source });
      this.success();
    } catch (e) {
      this.error.handleError(e, "Could not parse selected file");
    }
    this.loading = false;
  }

  success() {
    this.toastr.success(`"${this.source.name}" successfully added`);
    this.nav.navigateByUrl("");
  }

  removeUnusedFieldsFromSource() {
    this.source.username = undefined;
    this.source.password = undefined;
  }

  async submit() {
    this.source.name = this.source.name?.trim();
    switch (this.source.source_type) {
      case SourceType.M3U:
        await this.getM3U();
        break;
      case SourceType.M3ULink:
        await this.getM3ULink();
        break;
      case SourceType.Xtream:
        await this.getXtream();
        break;
      case SourceType.Custom:
        await this.custom();
        break;
      case SourceType.CustomImport:
        await this.customImport();
        break;
    }
  }

  async customImport() {
    const file = await open({
      multiple: false,
      directory: false,
      canCreateDirectories: false,
      title: "Select Lighthouse export file (.otvp)",
      filters: [{ name: "extension", extensions: ["otvp"] }],
    });
    if (file == null) {
      return;
    }
    let nameOverride = this.source.name?.trim();
    if (nameOverride == "") nameOverride = undefined;
    try {
      await invoke("import", { path: file, nameOverride: nameOverride });
      this.success();
    } catch (e) {
      this.error.handleError(e, "Invalid URL or credentials. Please try again");
    }
  }

  async custom() {
    this.loading = true;
    try {
      await invoke("add_custom_source", { name: this.source.name });
      this.success();
    } catch (e) {
      this.error.handleError(e, "Invalid URL or credentials. Please try again");
    }
    this.loading = false;
  }

  async getM3ULink() {
    this.removeUnusedFieldsFromSource();
    this.source.url = this.source.url?.trim();
    this.loading = true;
    try {
      await invoke("get_m3u8_from_link", { source: this.source });
      this.success();
    } catch (e) {
      this.error.handleError(e, "Invalid URL or credentials. Please try again");
    }
    this.loading = false;
  }

  async getXtream() {
    this.loading = true;
    this.source.use_tvg_id = undefined;
    this.source.url = this.source.url?.trim();
    this.source.username = this.source.username?.trim();
    this.source.password = this.source.password?.trim();
    if (!this.source?.url?.startsWith("http://") && !this.source?.url?.startsWith("https://")) {
      this.source.url = `http://${this.source.url}`;
      this.toastr.info("Since the given URL lacked a protocol, http was assumed");
    }
    let url = new URL(this.source.url);
    if (url.pathname == "/") {
      let result = await this.modalService.open(ConfirmModalComponent, {
        keyboard: false,
        backdrop: "static",
        centered: true,
        windowClass: "lh-setup-confirm-modal",
      }).result;
      if (result == "correct") {
        url.pathname = "/player_api.php";
        this.source.url = url.toString();
      }
    }
    try {
      await invoke("get_xtream", { source: this.source });
      this.success();
    } catch (e: any) {
      const errStr = typeof e === "string" ? e : (e?.message || "Invalid URL or credentials. Please try again");
      this.error.handleError(e, errStr);
    }
    this.loading = false;
  }

  async nuke() {
    const modalRef = this.modal.open(ConfirmDeleteModalComponent, {
      backdrop: "static",
      size: "xl",
    });
    modalRef.componentInstance.name = "ConfirmDeleteModal";
  }
}
