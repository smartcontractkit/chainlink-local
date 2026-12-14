// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CCIPReceiver} from "@chainlink/contracts-ccip/contracts/applications/CCIPReceiver.sol";
import {Client} from "@chainlink/contracts-ccip/contracts/libraries/Client.sol";

/**
 * THIS IS AN EXAMPLE CONTRACT THAT USES HARDCODED VALUES FOR CLARITY.
 * THIS IS AN EXAMPLE CONTRACT THAT USES UN-AUDITED CODE.
 * DO NOT USE THIS CODE IN PRODUCTION.
 *
 * Needs ~660k gas (30 fresh storage slots at 22.1k each): a message with a lower gas limit makes it run out of gas,
 * to test the gas limit override of a Solana -> EVM message.
 */
contract SvmGasHungryReceiver is CCIPReceiver {
    uint256[30] public slots;

    constructor(address router) CCIPReceiver(router) {}

    function _ccipReceive(Client.Any2EVMMessage memory) internal override {
        for (uint256 i = 0; i < 30; ++i) {
            slots[i] = i + 1;
        }
    }
}
