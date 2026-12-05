/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/mandate_vault.json`.
 */
export type MandateVault = {
  "address": "HxQ8h4dENXL4RrkFE3TnUCJLyVSnxqwZ4Hy4BTrFHPPC",
  "metadata": {
    "name": "mandateVault",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "AutoBroker mandate vault: the user's signed spending limits for an AI agent, enforced on chain"
  },
  "instructions": [
    {
      "name": "authorizeBid",
      "docs": [
        "Agent reserves up to `amount` for one lot (create or raise). Never above the per-lot limit."
      ],
      "discriminator": [
        220,
        173,
        22,
        95,
        40,
        150,
        167,
        123
      ],
      "accounts": [
        {
          "name": "agent",
          "writable": true,
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        },
        {
          "name": "bidAuth",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "arg",
                "path": "lotIdHash"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "lotIdHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "authorizeBidCosigned",
      "docs": [
        "Same, co-signed by the user: may go above the per-lot limit, never above the total cap."
      ],
      "discriminator": [
        169,
        41,
        210,
        131,
        166,
        95,
        60,
        107
      ],
      "accounts": [
        {
          "name": "agent",
          "writable": true,
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "user",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        },
        {
          "name": "bidAuth",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "arg",
                "path": "lotIdHash"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "lotIdHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "createMandate",
      "docs": [
        "User signs the mandate. On the Solana rail the whole cap moves into the vault."
      ],
      "discriminator": [
        230,
        170,
        158,
        68,
        33,
        169,
        16,
        158
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "mandate",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  110,
                  100,
                  97,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "user"
              },
              {
                "kind": "arg",
                "path": "args.mandateId"
              }
            ]
          }
        },
        {
          "name": "mint"
        },
        {
          "name": "userToken",
          "writable": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "account",
                "path": "tokenProgram"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenProgram"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "createMandateArgs"
            }
          }
        }
      ]
    },
    {
      "name": "recordRefund",
      "docs": [
        "Merchant gives money back. Solana rail: merchant -> vault. Both rails: `spent` goes down."
      ],
      "discriminator": [
        115,
        222,
        234,
        70,
        160,
        182,
        220,
        149
      ],
      "accounts": [
        {
          "name": "merchant",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "account",
                "path": "tokenProgram"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "merchantToken",
          "writable": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "releaseBid",
      "docs": [
        "Agent (walking away) or merchant (lost or unpaid lot) frees the reservation."
      ],
      "discriminator": [
        233,
        17,
        38,
        145,
        210,
        132,
        249,
        220
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "mandate",
          "writable": true,
          "relations": [
            "bidAuth"
          ]
        },
        {
          "name": "bidAuth",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "revoke",
      "docs": [
        "Kill switch: no new or raised authorizations from now on."
      ],
      "discriminator": [
        170,
        23,
        31,
        34,
        133,
        173,
        93,
        242
      ],
      "accounts": [
        {
          "name": "user",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        }
      ],
      "args": []
    },
    {
      "name": "setAuditRoot",
      "docs": [
        "Agent anchors the latest hash of its off-chain audit log."
      ],
      "discriminator": [
        16,
        205,
        23,
        223,
        9,
        107,
        190,
        23
      ],
      "accounts": [
        {
          "name": "agent",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "root",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "settleLot",
      "docs": [
        "Agent pays for a won lot. Solana rail: vault -> merchant. TBC rail: records the payment only.",
        "Allowed after a revoke (the lot was authorized before it), not after expiry."
      ],
      "discriminator": [
        21,
        3,
        57,
        120,
        104,
        167,
        119,
        214
      ],
      "accounts": [
        {
          "name": "agent",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true,
          "relations": [
            "bidAuth"
          ]
        },
        {
          "name": "bidAuth",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "account",
                "path": "tokenProgram"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "merchantToken",
          "writable": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": [
        {
          "name": "finalAmount",
          "type": "u64"
        },
        {
          "name": "paymentRef",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "withdraw",
      "docs": [
        "User takes back what is left in the vault: after expiry, or after a revoke once no bid is",
        "reserved."
      ],
      "discriminator": [
        183,
        18,
        70,
        156,
        148,
        109,
        161,
        34
      ],
      "accounts": [
        {
          "name": "user",
          "signer": true,
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "mandate",
          "writable": true
        },
        {
          "name": "mint",
          "relations": [
            "mandate"
          ]
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "mandate"
              },
              {
                "kind": "account",
                "path": "tokenProgram"
              },
              {
                "kind": "account",
                "path": "mint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "userToken",
          "writable": true
        },
        {
          "name": "tokenProgram"
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "bidAuth",
      "discriminator": [
        13,
        232,
        107,
        230,
        153,
        203,
        175,
        20
      ]
    },
    {
      "name": "mandate",
      "discriminator": [
        113,
        216,
        98,
        159,
        185,
        63,
        55,
        18
      ]
    }
  ],
  "events": [
    {
      "name": "auditRootSet",
      "discriminator": [
        7,
        60,
        222,
        144,
        16,
        222,
        79,
        93
      ]
    },
    {
      "name": "bidAuthorized",
      "discriminator": [
        145,
        36,
        185,
        231,
        52,
        49,
        19,
        131
      ]
    },
    {
      "name": "bidReleased",
      "discriminator": [
        240,
        28,
        254,
        1,
        179,
        13,
        163,
        243
      ]
    },
    {
      "name": "lotSettled",
      "discriminator": [
        87,
        217,
        89,
        245,
        32,
        86,
        22,
        175
      ]
    },
    {
      "name": "mandateCreated",
      "discriminator": [
        140,
        30,
        209,
        254,
        5,
        128,
        147,
        113
      ]
    },
    {
      "name": "mandateRevoked",
      "discriminator": [
        228,
        111,
        181,
        60,
        204,
        58,
        131,
        28
      ]
    },
    {
      "name": "refundRecorded",
      "discriminator": [
        211,
        189,
        39,
        165,
        240,
        5,
        113,
        91
      ]
    },
    {
      "name": "withdrawn",
      "discriminator": [
        20,
        89,
        223,
        198,
        194,
        124,
        219,
        13
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "overPerLot",
      "msg": "Bid is above the mandate's per-lot limit"
    },
    {
      "code": 6001,
      "name": "overTotalCap",
      "msg": "Spent plus reserved would exceed the mandate's total cap"
    },
    {
      "code": 6002,
      "name": "expired",
      "msg": "Mandate has expired"
    },
    {
      "code": 6003,
      "name": "revoked",
      "msg": "Mandate was revoked by the user"
    },
    {
      "code": 6004,
      "name": "wrongAgent",
      "msg": "Signer is not the agent named in the mandate"
    },
    {
      "code": 6005,
      "name": "tooManyLots",
      "msg": "Mandate has already won its maximum number of lots"
    },
    {
      "code": 6006,
      "name": "overAuthorized",
      "msg": "Amount is above what the bid authorization allows"
    },
    {
      "code": 6007,
      "name": "zeroCap",
      "msg": "Total cap must be greater than zero"
    },
    {
      "code": 6008,
      "name": "expiryInPast",
      "msg": "Expiry must be in the future"
    },
    {
      "code": 6009,
      "name": "invalidLimits",
      "msg": "Per-lot limit must be between 1 and the total cap, and max lots at least 1"
    },
    {
      "code": 6010,
      "name": "zeroAmount",
      "msg": "Amount must be greater than zero"
    },
    {
      "code": 6011,
      "name": "notARaise",
      "msg": "A bid authorization can only be raised"
    },
    {
      "code": 6012,
      "name": "bidNotActive",
      "msg": "Bid authorization is not active"
    },
    {
      "code": 6013,
      "name": "wrongMandate",
      "msg": "Bid authorization belongs to another mandate"
    },
    {
      "code": 6014,
      "name": "wrongMerchant",
      "msg": "Account does not belong to the mandate's merchant"
    },
    {
      "code": 6015,
      "name": "wrongMint",
      "msg": "Token mint does not match the mandate"
    },
    {
      "code": 6016,
      "name": "wrongUser",
      "msg": "Signer is not the user who created the mandate"
    },
    {
      "code": 6017,
      "name": "unauthorized",
      "msg": "Only the mandate's agent or merchant can release a bid"
    },
    {
      "code": 6018,
      "name": "refundTooLarge",
      "msg": "Refund is larger than the amount spent"
    },
    {
      "code": 6019,
      "name": "stillActive",
      "msg": "Mandate is still active: revoke it or wait for expiry"
    },
    {
      "code": 6020,
      "name": "reservedOutstanding",
      "msg": "Bids are still reserved: release them or wait for expiry"
    },
    {
      "code": 6021,
      "name": "mathOverflow",
      "msg": "Arithmetic overflow"
    }
  ],
  "types": [
    {
      "name": "auditRootSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "bidAuth",
      "docs": [
        "The agent's authorization to bid up to `amount` on one lot (AP2 \"cart mandate\").",
        "PDA: [\"bid\", mandate, lot_id_hash], where lot_id_hash = sha256(utf8(lotId))."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "lotIdHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "bidStatus"
              }
            }
          },
          {
            "name": "cosigned",
            "type": "bool"
          },
          {
            "name": "finalAmount",
            "docs": [
              "Set by settle_lot."
            ],
            "type": "u64"
          },
          {
            "name": "paymentRef",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "bidAuthorized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "lotIdHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "delta",
            "type": "u64"
          },
          {
            "name": "cosigned",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "bidReleased",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "lotIdHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "releasedBy",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "bidStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "active"
          },
          {
            "name": "released"
          },
          {
            "name": "settled"
          }
        ]
      }
    },
    {
      "name": "createMandateArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandateId",
            "type": "u64"
          },
          {
            "name": "rail",
            "type": {
              "defined": {
                "name": "rail"
              }
            }
          },
          {
            "name": "agent",
            "type": "pubkey"
          },
          {
            "name": "merchant",
            "type": "pubkey"
          },
          {
            "name": "totalCap",
            "type": "u64"
          },
          {
            "name": "maxPerLot",
            "type": "u64"
          },
          {
            "name": "maxLots",
            "type": "u16"
          },
          {
            "name": "expiresAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "lotSettled",
      "docs": [
        "The auction verifies payments with this event (apps/auction/API.md, pay_order)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "lotIdHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "finalAmount",
            "type": "u64"
          },
          {
            "name": "paymentRef",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "merchant",
            "type": "pubkey"
          },
          {
            "name": "rail",
            "type": {
              "defined": {
                "name": "rail"
              }
            }
          }
        ]
      }
    },
    {
      "name": "mandate",
      "docs": [
        "The user's signed limits for one agent and one merchant (AP2 \"intent mandate\").",
        "PDA: [\"mandate\", user, mandate_id (u64 little-endian)]."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "agent",
            "type": "pubkey"
          },
          {
            "name": "merchant",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "mandateId",
            "type": "u64"
          },
          {
            "name": "rail",
            "type": {
              "defined": {
                "name": "rail"
              }
            }
          },
          {
            "name": "totalCap",
            "docs": [
              "All amounts are test-USDC base units (6 decimals)."
            ],
            "type": "u64"
          },
          {
            "name": "maxPerLot",
            "type": "u64"
          },
          {
            "name": "spent",
            "type": "u64"
          },
          {
            "name": "reserved",
            "type": "u64"
          },
          {
            "name": "maxLots",
            "type": "u16"
          },
          {
            "name": "lotsWon",
            "type": "u16"
          },
          {
            "name": "expiresAt",
            "docs": [
              "Unix seconds. At and after this time nothing can be authorized or settled."
            ],
            "type": "i64"
          },
          {
            "name": "revoked",
            "type": "bool"
          },
          {
            "name": "auditRoot",
            "docs": [
              "Latest hash of the off-chain audit log."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "mandateCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "agent",
            "type": "pubkey"
          },
          {
            "name": "merchant",
            "type": "pubkey"
          },
          {
            "name": "rail",
            "type": {
              "defined": {
                "name": "rail"
              }
            }
          },
          {
            "name": "totalCap",
            "type": "u64"
          },
          {
            "name": "maxPerLot",
            "type": "u64"
          },
          {
            "name": "maxLots",
            "type": "u16"
          },
          {
            "name": "expiresAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "mandateRevoked",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "rail",
      "docs": [
        "How a won lot is paid. Borsh-encoded as one byte: 0 = Solana (test USDC from the vault),",
        "1 = TBC (card, paid off chain; settle_lot only records it)."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "solana"
          },
          {
            "name": "tbc"
          }
        ]
      }
    },
    {
      "name": "refundRecorded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "rail",
            "type": {
              "defined": {
                "name": "rail"
              }
            }
          }
        ]
      }
    },
    {
      "name": "withdrawn",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "mandate",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    }
  ]
};
