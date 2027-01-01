"""SSH CLI driver (Cisco IOS / IOS-XE / NX-OS, Juniper Junos) via Netmiko.

Old Catalysts (2960G, 3750E on IOS 12.2/15.0) only speak diffie-hellman-group1/14-sha1 and
ssh-rsa host keys. paramiko 4+ removed those, so requirements.txt pins paramiko<4.
"""
from __future__ import annotations

import re

from netmiko import ConnectHandler
from netmiko.exceptions import NetmikoAuthenticationException, NetmikoTimeoutException

from ..normalize.schema import DeviceFacts
from ..parsers import cisco_ios, cisco_nxos, iface_ios, iface_junos, iface_nxos, junos, nbr_ios, nbr_junos, nbr_nxos
from ..parsers.common import is_cli_error
from .base import Driver, DriverError, ProbeResult

PARSERS = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}
IFACE_PARSERS = {"ios": iface_ios, "nxos": iface_nxos, "junos": iface_junos}  # Phase 3
NBR_PARSERS = {"ios": nbr_ios, "nxos": nbr_nxos, "junos": nbr_junos}  # Phase 4
# Commands whose rejection is expected on some models (no stack / no FEX / no cluster)
OPTIONAL = {"show switch", "show fex", "show chassis cluster status"}

NETMIKO_TYPES = {
    "ios": "cisco_ios",  # IOS and IOS-XE share the CLI for everything we read
    "nxos": "cisco_nxos",
    "junos": "juniper_junos",
}
VENDORS = {"ios": "Cisco", "nxos": "Cisco", "junos": "Juniper"}
# Phase 13: the command that prints the whole configuration (read-only) and the format name of its output
CONFIG_COMMANDS = {
    "ios": ("show running-config", "ios"),
    "nxos": ("show running-config", "nxos"),
    "junos": ("show configuration | display set | no-more", "junos-set"),
}


def clean_config(text: str, platform: str) -> str:
    """Drop the echo/prompt leftovers Netmiko may keep, keep the configuration itself unchanged."""
    lines = (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines) + "\n" if lines else ""


def hostname_from_prompt(prompt: str, platform: str) -> str | None:
    p = (prompt or "").strip()
    if platform == "junos":
        # user@SRX-01>  or  {primary:node0}\nuser@SRX-01>
        m = re.search(r"@([^>#\s]+)[>#]\s*$", p)
        return m.group(1) if m else None
    m = re.match(r"^([^\s#>(]+)", p)  # CORE-01#  CORE-01(config)#  N5K-01#
    return m.group(1) if m else None


class SshCliDriver(Driver):
    transport = "ssh"

    def __init__(self, host, credential, platform: str, timeout: float = 15.0):
        super().__init__(host, credential, timeout)
        if platform not in NETMIKO_TYPES:
            raise DriverError(f"Unsupported SSH platform {platform!r}")
        self.platform = platform
        self.name = f"ssh:{platform}"

    def _connect(self):
        c = self.credential
        if c.kind != "ssh":
            raise DriverError(f"Credential kind {c.kind!r} is not an SSH credential")
        kwargs = dict(
            device_type=NETMIKO_TYPES[self.platform],
            host=self.host,
            port=int(c.params.get("port", 22)),
            username=c.username,
            password=c.secret.get("password") or "",
            secret=c.secret.get("enable_secret") or "",
            timeout=self.timeout,
            conn_timeout=min(self.timeout, 10),
            auth_timeout=min(self.timeout, 10),
            banner_timeout=min(self.timeout, 10),
            allow_agent=False,
            use_keys=False,
            system_host_keys=False,
            fast_cli=False,  # old 2960/3750 CPUs are slow; correctness over speed
        )
        try:
            return ConnectHandler(**kwargs)
        except NetmikoAuthenticationException as e:
            raise DriverError("SSH authentication failed") from e
        except NetmikoTimeoutException as e:
            raise DriverError("SSH timeout / host unreachable") from e
        except Exception as e:  # noqa: BLE001 - surface the reason, never the credentials
            raise DriverError(f"SSH connection failed: {type(e).__name__}: {e}") from e

    def probe(self) -> ProbeResult:
        conn = self._connect()
        try:
            prompt = conn.find_prompt()
        finally:
            try:
                conn.disconnect()
            except Exception:  # noqa: BLE001
                pass
        device = DeviceFacts(
            hostname=hostname_from_prompt(prompt, self.platform),
            vendor=VENDORS.get(self.platform),
            platform=self.platform,
        )
        return ProbeResult(device=device, transport="ssh", driver=self.name)

    def facts(self) -> ProbeResult:
        """Run the platform's read-only `show` commands and parse them (no config mode, no writes)."""
        parser = PARSERS[self.platform]
        conn = self._connect()
        outputs: dict[str, str] = {}
        warnings: list[str] = []
        ifp = IFACE_PARSERS[self.platform]
        nbp = NBR_PARSERS[self.platform]
        optional = OPTIONAL | set(ifp.OPTIONAL) | set(nbp.OPTIONAL)
        try:
            prompt = conn.find_prompt()
            for cmd in (*parser.COMMANDS, *ifp.COMMANDS, *nbp.COMMANDS):
                full = f"{cmd} | no-more" if self.platform == "junos" else cmd
                # interface tables of a big stack or Nexus with FEX can take a while
                budget = max(30, self.timeout * 2) if cmd in parser.COMMANDS else max(120, self.timeout * 4)
                try:
                    out = conn.send_command(full, read_timeout=budget, strip_command=True, strip_prompt=True)
                except Exception as e:  # noqa: BLE001 - one slow command must not lose the others
                    warnings.append(f"{cmd}: {type(e).__name__}")
                    continue
                if is_cli_error(out):
                    if cmd not in optional:
                        warnings.append(f"{cmd}: rejected by device")
                    outputs[cmd] = ""
                else:
                    outputs[cmd] = out
        finally:
            try:
                conn.disconnect()
            except Exception:  # noqa: BLE001
                pass
        if not outputs.get("show version"):
            raise DriverError("show version returned nothing; check privilege level of the SSH user")
        device, parse_warnings = parser.build_facts(outputs)
        if not device.hostname:
            device = device.model_copy(update={"hostname": hostname_from_prompt(prompt, self.platform)})
        try:
            interfaces, vlans, if_warnings = ifp.build_interfaces(outputs)
        except Exception as e:  # noqa: BLE001 - a parser bug must not lose the inventory
            interfaces, vlans, if_warnings = [], [], [f"interface parser failed: {type(e).__name__}: {e}"]
        try:
            neighbors, nb_warnings = nbp.build_neighbors(outputs, self.platform)
        except Exception as e:  # noqa: BLE001
            neighbors, nb_warnings = [], [f"neighbour parser failed: {type(e).__name__}: {e}"]
        return ProbeResult(device=device, transport="ssh", driver=self.name,
                           warnings=warnings + parse_warnings + if_warnings + nb_warnings,
                           interfaces=interfaces, vlans=vlans, neighbors=neighbors)

    def config(self) -> tuple[str, str, list[str]]:
        """Phase 13: the running configuration (show command only; no config mode, nothing written)."""
        cmd, fmt = CONFIG_COMMANDS[self.platform]
        conn = self._connect()
        warnings: list[str] = []
        try:
            prompt = conn.find_prompt()
            # IOS shows the running config only at privilege 15: enter enable mode when the credential has the secret
            if self.platform == "ios" and prompt.strip().endswith(">"):
                if self.credential.secret.get("enable_secret"):
                    try:
                        conn.enable()
                    except Exception as e:  # noqa: BLE001
                        raise DriverError(f"enable failed ({type(e).__name__}): check the enable secret on the credential") from e
                else:
                    warnings.append("user is not at privilege 15 and the credential has no enable secret")
            budget = max(180, self.timeout * 4)  # a big Nexus or a stack prints for a while
            try:
                out = conn.send_command(cmd, read_timeout=budget, strip_command=True, strip_prompt=True)
            except Exception as e:  # noqa: BLE001
                raise DriverError(f"{cmd}: no complete answer ({type(e).__name__})") from e
        finally:
            try:
                conn.disconnect()
            except Exception:  # noqa: BLE001
                pass
        if is_cli_error(out):
            hint = " (the SSH user needs privilege 15, or an enable secret on the credential)" if self.platform == "ios" else ""
            raise DriverError(f"{cmd} was refused by the device{hint}")
        text = clean_config(out, self.platform)
        if len(text.strip().splitlines()) < 3:
            raise DriverError(f"{cmd} returned almost nothing{' (privilege too low?)' if self.platform == 'ios' else ''}")
        return text, fmt, warnings

