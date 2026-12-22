use anchor_lang::prelude::*;

declare_id!("ArgYg6m9JrvYqWFaoaaCBspAVDHD8omucxuCiPWsxB5h");

pub const STATE_SEED: &[u8] = b"state";
/// Seed of the OffRamp's signer PDA for this program: the OffRamp signs every `ccip_receive` with it.
pub const EXTERNAL_EXECUTION_CONFIG_SEED: &[u8] = b"external_execution_config";
/// Seed of the Router's PDA that exists only for OffRamps the Router allows, per source chain.
pub const ALLOWED_OFFRAMP_SEED: &[u8] = b"allowed_offramp";
pub const MAX_DATA_LEN: usize = 256;
/// Seed of this program's PDA that signs its sends to the Router and pays their fee.
pub const CCIP_SENDER_SEED: &[u8] = b"ccip_sender";

#[program]
pub mod ccip_hello {
    use super::*;

    /// Stores the CCIP Router this program trusts. Only the program's upgrade authority may call it, so nobody can
    /// initialize the program first, between its deployment and yours, with a Router of their own.
    pub fn initialize(ctx: Context<Initialize>, router: Pubkey) -> Result<()> {
        let state = &mut ctx.accounts.state;
        state.owner = ctx.accounts.owner.key();
        state.router = router;
        Ok(())
    }

    /// Called by the CCIP OffRamp for every message sent to this program. The account checks make sure the call comes
    /// from an OffRamp the trusted Router allows; they do not check who sent the message. If only some senders may
    /// reach your program, also check `message.source_chain_selector` and `message.sender` against your own allowlist.
    pub fn ccip_receive(ctx: Context<CcipReceive>, message: Any2SVMMessage) -> Result<()> {
        let state = &mut ctx.accounts.state;
        require!(!state.paused, HelloError::Paused);
        require!(message.data.len() <= MAX_DATA_LEN, HelloError::DataTooLong);
        state.received += 1;
        state.last_source_chain_selector = message.source_chain_selector;
        state.last_sender = message.sender;
        state.last_data = message.data;
        emit!(MessageReceived { message_id: message.message_id });
        Ok(())
    }

    /// Sends a message to an EVM chain through the CCIP Router, signed by this program's `ccip_sender` PDA.
    /// `router_data` and the remaining accounts are the Router instruction `svm.sendInstruction` built for that PDA.
    /// `max_fee` lamports move from the owner to the PDA first, as the Router takes its fee from the PDA; whatever it
    /// does not take goes back to the owner. Only the owner may call this: the PDA signs any Router instruction it is
    /// given, so do not open it to other callers without checking what they send.
    pub fn send_to_evm<'info>(ctx: Context<'info, SendToEvm<'info>>, router_data: Vec<u8>, max_fee: u64) -> Result<()> {
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.ccip_sender.to_account_info(),
                },
            ),
            max_fee,
        )?;
        let sender = ctx.accounts.ccip_sender.key();
        let instruction = anchor_lang::solana_program::instruction::Instruction {
            program_id: ctx.accounts.router.key(),
            accounts: ctx
                .remaining_accounts
                .iter()
                .map(|account| AccountMeta {
                    pubkey: account.key(),
                    is_signer: account.key() == sender,
                    is_writable: account.is_writable,
                })
                .collect(),
            data: router_data,
        };
        let seeds: &[&[u8]] = &[CCIP_SENDER_SEED, &[ctx.bumps.ccip_sender]];
        anchor_lang::solana_program::program::invoke_signed(&instruction, ctx.remaining_accounts, &[seeds])?;
        // Return what the Router did not take, so no SOL is left in the PDA.
        let unspent = ctx.accounts.ccip_sender.lamports();
        if unspent > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Transfer {
                        from: ctx.accounts.ccip_sender.to_account_info(),
                        to: ctx.accounts.owner.to_account_info(),
                    },
                    &[seeds],
                ),
                unspent,
            )?;
        }
        ctx.accounts.state.sent += 1;
        Ok(())
    }

    /// While paused, `ccip_receive` fails, so the message can be retried later.
    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        ctx.accounts.state.paused = paused;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(init, payer = owner, space = 8 + HelloState::INIT_SPACE, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, HelloState>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, crate::program::CcipHello>,
    #[account(constraint = program_data.upgrade_authority_address == Some(owner.key()) @ HelloError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
}

#[derive(Accounts)]
#[instruction(message: Any2SVMMessage)]
pub struct CcipReceive<'info> {
    /// The OffRamp's signer PDA for this program. The OffRamp passes it first.
    #[account(seeds = [EXTERNAL_EXECUTION_CONFIG_SEED, crate::ID.as_ref()], bump, seeds::program = offramp_program.key())]
    pub authority: Signer<'info>,
    /// CHECK: the OffRamp program, second. Only used to derive the two PDAs.
    pub offramp_program: UncheckedAccount<'info>,
    /// CHECK: third. The Router's PDA for this OffRamp and source chain: it exists, owned by the trusted Router,
    /// only if the Router allows the OffRamp. This is what makes the call trustworthy.
    #[account(
        owner = state.router @ HelloError::InvalidCaller,
        seeds = [ALLOWED_OFFRAMP_SEED, message.source_chain_selector.to_le_bytes().as_ref(), offramp_program.key().as_ref()],
        bump,
        seeds::program = state.router,
    )]
    pub allowed_offramp: UncheckedAccount<'info>,
    // Your own accounts follow, in the order of the message's extra args.
    #[account(mut, seeds = [STATE_SEED], bump)]
    pub state: Account<'info, HelloState>,
}

#[derive(Accounts)]
pub struct SendToEvm<'info> {
    #[account(mut, seeds = [STATE_SEED], bump, has_one = owner, has_one = router)]
    pub state: Account<'info, HelloState>,
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: this program's PDA, a plain system account: it signs the Router instruction and pays the fee.
    #[account(mut, seeds = [CCIP_SENDER_SEED], bump)]
    pub ccip_sender: UncheckedAccount<'info>,
    /// CHECK: the Router stored at initialization (`has_one = router`).
    pub router: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    #[account(mut, seeds = [STATE_SEED], bump, has_one = owner)]
    pub state: Account<'info, HelloState>,
    pub owner: Signer<'info>,
}

#[account]
#[derive(InitSpace)]
pub struct HelloState {
    pub owner: Pubkey,
    pub router: Pubkey,
    pub paused: bool,
    pub received: u64,
    pub sent: u64,
    pub last_source_chain_selector: u64,
    #[max_len(32)]
    pub last_sender: Vec<u8>,
    #[max_len(256)]
    pub last_data: Vec<u8>,
}

/// The message the OffRamp passes to `ccip_receive`, Borsh-encoded in this field order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct Any2SVMMessage {
    pub message_id: [u8; 32],
    pub source_chain_selector: u64,
    pub sender: Vec<u8>,
    pub data: Vec<u8>,
    pub token_amounts: Vec<SVMTokenAmount>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct SVMTokenAmount {
    pub token: Pubkey,
    pub amount: u64,
}

#[event]
pub struct MessageReceived {
    pub message_id: [u8; 32],
}

#[error_code]
pub enum HelloError {
    #[msg("The caller is not an OffRamp the Router allows")]
    InvalidCaller,
    #[msg("Receiving is paused")]
    Paused,
    #[msg("The message data is longer than 256 bytes")]
    DataTooLong,
    #[msg("Only the program's upgrade authority can initialize it")]
    Unauthorized,
}
