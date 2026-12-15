{ config, lib, pkgs, sys, ... }:

let
  isDesktop = config.envy.linux.option == "desktop";
  selected = isDesktop && !(builtins.elem "ddns-go" config.envy.software.nix.packages.exclude);
  home = config.home.homeDirectory;
  configTarget = ".ddns_go_config.yaml";
  configPath = "${home}/${configTarget}";
  seedTemplate = ../../../files/ddns-go/config.template.yaml;

  # The only key envY enforces. dnsconf is an array and user/webhook hold
  # application-owned credentials, so they are never declared here.
  enforced = { notallowwanaccess = true; };
  mergeSource = sys.config.mergeWritableSource {
    name = "ddns-go-config";
    data = enforced;
  };
in
{
  config = lib.mkMerge [
    (lib.mkIf isDesktop {
      envy.software.nix.packages.include = [ pkgs.ddns-go ];
      envy.software.nix.packages.references."ddns-go" = "nix:ddns-go";
    })
    (lib.mkIf selected {
      systemd.user.startServices = lib.mkDefault "sd-switch";
      systemd.user.services.ddns-go = {
        Unit = {
          Description = "ddns-go dynamic DNS client";
          After = [ "network-online.target" ];
          Wants = [ "network-online.target" ];
        };

        Service = {
          ExecStart = "${pkgs.ddns-go}/bin/ddns-go -c ${configPath}";
          WorkingDirectory = home;
          Restart = "always";
          RestartSec = 5;
          UMask = "0077";
        };

        Install.WantedBy = [ "default.target" ];
      };

      # Seed the template once. Afterwards ddns-go owns the file, so this entry
      # must stay ahead of the merge entry that would create an empty file.
      home.activation.seedDdnsGoConfig = lib.hm.dag.entryBetween
        [ "mergeDdnsGoConfig" ] [ "userBoundary" ] ''
          _LOG_CTX="seedDdnsGoConfig"
          if [ -z "$DRY_RUN_CMD" ] && [ ! -e "${configPath}" ]; then
            log_info "Seeding ddns-go configuration template..."
            ${sys.cmds.install} -m 0600 "${seedTemplate}" "${configPath}"
          fi
        '';

      home.activation.mergeDdnsGoConfig = sys.mergeWritable {
        name = "ddns-go-config";
        format = "yaml";
        target = configTarget;
        data = enforced;
      };

      # ddns-go caches its configuration in memory, so an active service has to
      # restart before the enforced key takes effect.
      home.activation.restartDdnsGo = lib.hm.dag.entryAfter
        [ "userBoundary" "mergeDdnsGoConfig" ] ''
          _LOG_CTX="restartDdnsGo"
          if [ -z "$DRY_RUN_CMD" ] && ${sys.cmds.systemctl} --user is-active --quiet ddns-go.service; then
            log_info "Restarting ddns-go to apply the merged configuration..."
            ${sys.cmds.systemctl} --user try-restart ddns-go.service
          fi
        '';

      # A user service stops at logout; linger keeps ddns-go resident.
      home.activation.ddnsGoLinger = sys.task.activation {
        name = "ddnsGoLinger";
        message = "Ensuring systemd linger for ddns-go...";
        script = ''
          LOGINCTL="$(command -v loginctl || echo ${pkgs.systemd}/bin/loginctl)"
          if [ "$("$LOGINCTL" show-user ${config.home.username} --property=Linger --value 2>/dev/null)" != "yes" ]; then
            esudo "$LOGINCTL" enable-linger ${config.home.username}
          fi
        '';
      };

      envy.machine.activationActions = [
        {
          id = "ddns-go-config";
          owner = "modules/desktops/linux/ddns-go.nix";
          manager = "structured-merge";
          summary = "Seed and merge envY ddns-go defaults into the writable ${configPath}.";
          effects = [
            "Seed the configuration template once when the file does not exist."
            "Re-apply notallowwanaccess while retaining every unmanaged key."
          ];
          verification = "Compare the declared JSON artifact with the target using the existing structured merge rules; inspection does not write the target or run activation.";
          repeatability = "The existing merge reapplies declared keys; concurrent ddns-go writes may conflict. This description does not authorize a retry.";
          rollbackBoundary = "A generation rollback does not restore the previous writable file; removed declarations do not restore overwritten values.";
          merge = {
            target = configPath;
            format = "yaml";
            source = toString mergeSource;
            managedKeys = [ ];
            managedKeyPrefixes = { };
          };
        }
      ];
    })
  ];
}
