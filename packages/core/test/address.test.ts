import { describe, expect, it } from "vitest";

import {
  assertPeerMatches,
  checkAddresses,
  checkTargetUrl,
  classifyAddress,
} from "../src/domain/address.js";

describe("classifyAddress", () => {
  it("separates the addresses the fetcher may reach from the ones it may not", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["93.184.216.34", "public"],
      ["10.0.0.1", "private"],
      ["172.16.0.1", "private"],
      ["172.31.255.254", "private"],
      ["172.32.0.1", "public"],
      ["192.168.1.1", "private"],
      ["127.0.0.1", "loopback"],
      ["127.255.255.254", "loopback"],
      ["169.254.169.254", "metadata"],
      ["169.254.1.1", "link_local"],
      ["100.100.100.200", "reserved"],
      ["0.0.0.0", "reserved"],
      ["198.51.100.7", "reserved"],
      ["203.0.113.9", "reserved"],
      ["224.0.0.1", "multicast"],
      ["255.255.255.255", "reserved"],
      ["::1", "loopback"],
      ["[::1]", "loopback"],
      ["::", "unspecified"],
      ["fe80::1", "link_local"],
      ["fc00::1", "private"],
      ["fd12:3456::1", "private"],
      ["ff02::1", "multicast"],
      ["2001:db8::1", "reserved"],
      ["2606:4700::1111", "public"],
      ["::ffff:127.0.0.1", "loopback"],
      ["::ffff:10.0.0.1", "private"],
      ["::ffff:93.184.216.34", "public"],
      ["fe80::1%eth0", "link_local"],
    ];

    for (const [address, expected] of cases) {
      expect(classifyAddress(address), address).toBe(expected);
    }
  });

  it("says invalid rather than guessing at nonsense", () => {
    for (const address of ["", "localhost", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.4:80", "::gggg"]) {
      expect(classifyAddress(address), address).toBe("invalid");
    }
  });
});

describe("checkTargetUrl", () => {
  it("accepts the two schemes and their default ports", () => {
    expect(checkTargetUrl("https://example.com/a")).toEqual({
      ok: true,
      value: { scheme: "https", host: "example.com", port: 443 },
    });
    expect(checkTargetUrl("http://example.com:80/a")).toEqual({
      ok: true,
      value: { scheme: "http", host: "example.com", port: 80 },
    });
  });

  it("unwraps an IPv6 host so a resolver can be asked about it", () => {
    expect(checkTargetUrl("http://[::1]/a")).toEqual({
      ok: true,
      value: { scheme: "http", host: "::1", port: 80 },
    });
  });

  it("refuses schemes, credentials and ports the fetcher will not dial", () => {
    const rejected: readonly (readonly [string, string])[] = [
      ["ftp://example.com/a", "bad_scheme"],
      ["file:///etc/passwd", "bad_scheme"],
      ["mailto:someone@example.com", "bad_scheme"],
      ["https://user:pw@example.com/", "credentials"],
      ["http://example.com:8080/", "bad_port"],
      ["http://example.com:22/", "bad_port"],
      ["not a url", "bad_scheme"],
    ];

    for (const [raw, reason] of rejected) {
      const result = checkTargetUrl(raw);
      expect(result.ok, raw).toBe(false);

      if (!result.ok) {
        expect(result.error.code).toBe("E_FETCH_BLOCKED");
        expect(result.error.details?.["reason"]).toBe(reason);
      }
    }
  });
});

describe("checkAddresses", () => {
  it("passes public addresses through in the order they arrived", () => {
    const result = checkAddresses("example.com", ["93.184.216.34", "2606:4700::1111"]);

    expect(result.ok && result.value).toEqual(["93.184.216.34", "2606:4700::1111"]);
  });

  it("rejects the whole answer when one address is not public", () => {
    const result = checkAddresses("example.com", ["93.184.216.34", "10.0.0.1"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("E_FETCH_BLOCKED");
      expect(result.error.details?.["reason"]).toBe("private_address");
    }
  });

  it("names the metadata address as such", () => {
    const result = checkAddresses("169.254.169.254", ["169.254.169.254"]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.["reason"]).toBe("metadata_address");
    }
  });

  it("rejects the cloud metadata hostnames by name", () => {
    for (const host of ["metadata.google.internal", "metadata.goog", "instance-data"]) {
      const result = checkAddresses(host, ["93.184.216.34"]);
      expect(result.ok, host).toBe(false);
      if (!result.ok) {
        expect(result.error.details?.["reason"]).toBe("metadata_address");
      }
    }
  });

  it("refuses an empty or unreadable answer instead of dialling nothing", () => {
    expect(checkAddresses("example.com", []).ok).toBe(false);

    const garbage = checkAddresses("example.com", ["localhost"]);
    expect(garbage.ok).toBe(false);
    if (!garbage.ok) {
      expect(garbage.error.details?.["reason"]).toBe("unresolvable");
    }
  });
});

describe("assertPeerMatches", () => {
  it("accepts the address it validated", () => {
    expect(assertPeerMatches(["93.184.216.34"], "93.184.216.34").ok).toBe(true);
  });

  it("accepts a mapped form of the address it validated", () => {
    expect(assertPeerMatches(["93.184.216.34"], "::ffff:93.184.216.34").ok).toBe(true);
  });

  it("calls a different peer what it is", () => {
    const result = assertPeerMatches(["93.184.216.34"], "10.0.0.1");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("E_FETCH_BLOCKED");
      expect(result.error.details?.["reason"]).toBe("rebinding");
    }
  });
});
