# The factory host (fr-factory#21). Imports the fr-factory modules; with no VM
# slots declared their VM part is inert (the slot-based primitive is being
# replaced, fr-factory#18), so what runs today is OpenBao and locja.
# stocznia has no package or module yet; the rest of this file is what it and
# the VM tests need from the host.
{ pkgs, inputs, ... }:
let
  # maliketh terminates TLS for locja.free-rat.dev (infra/caddy.nix) and
  # proxies to blaidd over the LAN.
  maliketh = "192.168.1.107";
  locjaPort = 8090;
in
{
  imports = [ inputs.fr-factory.nixosModules.default ];

  services.fr-factory = {
    enable = true;
    # OpenBao (fr-factory default): loopback only, manual unseal after every
    # boot; first setup and the unseal routine are in fr-factory docs/INSTALL.md.
    locja = {
      enable = true;
      listenAddress = "0.0.0.0"; # the firewall below lets only maliketh in
      port = locjaPort;
      publicUrl = "https://locja.free-rat.dev";
      forgejoUrl = "https://git.free-rat.dev";
      # TODO: client ID of the Forgejo OAuth2 app (redirect URI
      # https://locja.free-rat.dev/auth/callback); the secret goes into OpenBao.
      oauthClientId = "TODO-forgejo-oauth-client-id";
      allowedUsers = [ "Free-Rat" ];
    };
  };

  # locja's port, from maliketh only. Plain LAN for now; WireGuard between
  # maliketh and blaidd is planned (TODO #1).
  networking.firewall.extraCommands = ''
    iptables -A nixos-fw -p tcp -s ${maliketh} --dport ${toString locjaPort} -j nixos-fw-accept
  '';
  networking.firewall.extraStopCommands = ''
    iptables -D nixos-fw -p tcp -s ${maliketh} --dport ${toString locjaPort} -j nixos-fw-accept || true
  '';

  # tap devices and vsock for cloud-hypervisor VMs (vhost_vsock is in configuration.nix).
  boot.kernelModules = [ "tun" "vhost_net" ];

  # Tools stocznia and the bootstrap scripts call: a namespace per run, a tap
  # and veth in it, nft rules inside it, virtiofsd for the dedicated store.
  environment.systemPackages = with pkgs; [
    cloud-hypervisor
    virtiofsd
    socat
    iproute2
    nftables
    util-linux
    jq
  ];

  # Service user of stocznia. It gets CAP_SYS_ADMIN and CAP_NET_ADMIN from its
  # systemd unit later, not from here. `kvm` gives access to /dev/kvm.
  users.groups.stocznia = { };
  users.users.stocznia = {
    isSystemUser = true;
    group = "stocznia";
    extraGroups = [ "kvm" ];
    home = "/var/lib/stocznia";
  };

  # Per-run directories and the dedicated store (stocznia ADR 1 and 2). Both
  # live on the SSD, outside /nix/store.
  systemd.tmpfiles.rules = [
    "d /var/lib/stocznia 0750 stocznia stocznia -"
    "d /var/lib/stocznia/runs 0750 stocznia stocznia -"
    "d /var/lib/stocznia/store 0750 stocznia stocznia -"
  ];

  # Deliberately not set yet (decide with the first stocznia deployment):
  # - net.ipv4.ip_forward and host masquerade: only the build VM needs egress.
  # - zram or swap: it would change the measured capacity (about 4 VMs of 1 GiB).
  # - Attic (services.fr-factory.attic, off by default).
}
